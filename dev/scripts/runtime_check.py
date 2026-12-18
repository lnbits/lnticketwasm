"""Compiled component checks against the real LNbits host and isolated SQLite storage."""
import asyncio
import json
import os
import sys
import socket
import httpx
from contextlib import ExitStack
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

ROOT = Path(__file__).resolve().parents[5]
EXT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
TEMP = TemporaryDirectory(prefix="lnbits-clone-runtime-")
os.environ["DEBUG"] = "false"
os.environ["LNBITS_DATA_FOLDER"] = TEMP.name
os.environ["LNBITS_DATABASE_URL"] = ""
os.environ["LNBITS_BACKEND_WALLET_CLASS"] = "FakeWallet"
os.environ["LNBITS_WASM_EXTENSIONS_PATH"] = str(EXT.parent)

from bolt11 import decode
from lnbits.core.models.wallets import Wallet
from lnbits.core.services.extensions import wasm_runtime_limit_defaults
from lnbits.core.wasm_ext.api.host import ExtensionHostAPI
from lnbits.core.wasm_ext.storage.crud import _run_storage_migration
from lnbits.core.wasm_ext.wasm.invoke import _invoke_wasm_extension_export_sync, invoke_wasm_extension_export
from lnbits.core.wasm_ext.wasm.loader import load_wasm_extension
from lnbits.db import Database
from lnbits.helpers import sha256s
from lnbits.settings import settings
from lnbits.wallets.fake import FakeWallet
from lnbits.utils.safe_http import SafeHttpClient

async def main():
    settings.lnbits_data_folder = TEMP.name
    settings.lnbits_database_url = None
    settings.lnbits_wasm_extensions_path = str(EXT.parent)
    extension = load_wasm_extension(EXT.name)
    kind = EXT.name.removesuffix("wasm")
    async with Database(f"ext_{extension.id}").connect() as conn:
        for migration in sorted((EXT / "storage/migrations").glob("*.json")):
            await _run_storage_migration(conn, migration)
    wallet = Wallet(id="wallet-1",user="alice",name="Wallet",adminkey="unused",inkey="unused")
    fake = FakeWallet()
    created = []
    async def create_payment(wallet_id, data, **kwargs):
        invoice = await fake.create_invoice(int(data.amount), memo=data.memo,
            unhashed_description=bytes.fromhex(data.unhashed_description) if data.unhashed_description else None)
        created.append((invoice, data, kwargs["extension_context"]))
        return SimpleNamespace(payment_hash=invoice.checking_id,checking_id=invoice.checking_id,
            payment_request=invoice.payment_request,bolt11=invoice.payment_request)
    limits = wasm_runtime_limit_defaults()
    loop = asyncio.get_running_loop()
    async def call(name, data=None, owner="alice", public=False, permissions=None):
        api = ExtensionHostAPI(extension.id, permissions if permissions is not None else extension.config.permissions,
            user_id=None if public else owner,context="event" if public else "user",owner_id=sha256s(owner))
        return await asyncio.to_thread(_invoke_wasm_extension_export_sync, extension, name, data or {}, api, loop, "clone-check", limits)
    def value(response):
        if response.get("ok") is False: raise RuntimeError(response)
        return response.get("data",response)
    with ExitStack() as stack:
        stack.enter_context(patch("lnbits.core.crud.wallets.get_wallet",AsyncMock(return_value=wallet)))
        stack.enter_context(patch("lnbits.core.crud.wallets.get_wallets",AsyncMock(return_value=[wallet])))
        stack.enter_context(patch("lnbits.core.services.payments.create_payment_request",side_effect=create_payment))
        # Exercise the actual HTTPS origin policy and SafeHttpClient with simulated DNS and transport.
        handler = Mock(side_effect=lambda request: httpx.Response(503))
        original_init = SafeHttpClient.__init__

        def init(client, **kwargs):
            original_init(client, **kwargs)
            client.client._transport = httpx.MockTransport(handler)

        stack.enter_context(patch.object(SafeHttpClient, "__init__", init))
        stack.enter_context(patch.object(loop, "getaddrinfo", AsyncMock(return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))
        ])))
        origin = "https://hooks.example.com"
        granted = [
            p if p.id != "http.request" else {"id":p.id, "policies":[{"host":origin}]}
            for p in extension.config.permissions
        ]
        data = {"wallet":"wallet-1"}
        if kind == "lnticket": data.update(name="Support",description="Ask",amount=5,flatrate=False,webhook=origin+"/ticket")
        elif kind == "eightball": data.update(name="Fortune ⚡",description="Ask",wordlist="Yes\nNo",lnurlpayamount=10,base_url="https://example.com")
        else: data.update(currency="sats",status="open",company_name="Company",items=[{"description":"Item","amount":21,"quantity":2}])
        source = value(await call("create-source",data))
        assert value(await call("list-sources"))["total"] == 1
        assert value(await call("list-sources",owner="bob"))["total"] == 0
        assert (await call("delete-source",{"id":source["id"]},owner="bob"))["ok"] is False
        public = value(await call("get-public",{"id":source["id"]},public=True))
        assert "wallet" not in public and "wordlist" not in public and "webhook" not in public
        req={"id":source["id"]}
        if kind == "lnticket": req.update(name="Customer",email="buyer@example.com",ltext="two words",sats=1,submission="1"*32)
        if kind == "invoices": req["famount"]=21
        result = value(await call("create-payment",req,public=True))
        assert value(await call("list-unsettled"))["data"] == [result["attempt"]]
        assert value(await call("list-unsettled", owner="bob"))["data"] == []
        invoice, invoice_data, binding = created[-1]
        if kind == "eightball":
            lnurl = value(await call("lnurl-pay",{"id":source["id"]},public=True))
            assert decode(invoice.payment_request).description_hash == sha256(lnurl["metadata"].encode()).hexdigest()
        event={"extension":extension.id,"status":"success","pending":False,"paymentHash":result["payment_hash"],
            "walletId":wallet.id,"amount":int(decode(invoice.payment_request).amount_msat),"extra":invoice_data.extra,
            "payment":{"extension_context":binding.model_dump(mode="json")}}
        settled = SimpleNamespace(
            is_in=True, payment_hash=result["payment_hash"], extension=extension.id,
            wallet_id=wallet.id, extension_context=binding, amount=event["amount"],
            success=True, pending=False, failed=False
        )
        with patch("lnbits.core.crud.payments.get_standalone_payment", AsyncMock(return_value=settled)):
            settled.success, settled.pending = False, True
            assert value(await call("create-payment", req, public=True)) == result
            assert len(created) == 1
            settled.success, settled.pending = True, False
            status_request = {"attempt":result["attempt"]}
            assert value(await call("payment-status",status_request,public=True)) == {"paid":True}
            assert value(await call("create-payment", req, public=True)) == {**status_request, "paid":True}
            handler.assert_not_called()
            assert value(await call("list-unsettled"))["data"] == [result["attempt"]]
            assert value(await call("list-records"))["data"][0]["webhook_status"] == "queued"
            assert value(await call("recover-payment",status_request,permissions=granted)) == {"paid":True}
            assert value(await call("list-unsettled"))["data"] == []
            assert handler.call_count == 1
            request = handler.call_args.args[0]
            assert request.headers["x-lnbits-ticket-id"] == result["payment_hash"]
            assert request.headers["host"] == "hooks.example.com"
            assert request.method == "POST" and request.url.path == "/ticket"
            assert json.loads(request.content) == {
                "form":source["id"], "name":"Customer", "email":"buyer@example.com", "content":"two words"
            }
        value(await call("handle-invoice-paid",event,public=True))
        value(await call("handle-invoice-paid",event,public=True))
        assert value(await call("list-records"))["total"] == 1
        assert value(await call("payment-status",{"attempt":result["attempt"]},public=True))["paid"] is True
        record = value(await call("list-records"))["data"][0]
        assert record["webhook_status"] == "failed" and record["webhook_code"] == 503
        ticket = {"id":record["id"]}
        # An empty grant denies the request before the transport.
        try:
            assert not (await call("retry-webhook", ticket))["ok"]
        except PermissionError:
            pass
        assert handler.call_count == 1
        assert value(await call("list-records"))["data"][0]["webhook_status"] == "unconfirmed"
        handler.side_effect = lambda request: httpx.Response(204)
        assert value(await call("retry-webhook",ticket,permissions=granted))["status"] == "delivered"
        assert value(await call("retry-webhook",ticket,permissions=granted))["status"] == "delivered"
        assert handler.call_count == 2
        value(await call("delete-record",ticket))
        assert not (await call("retry-webhook",ticket,permissions=granted))["ok"]
        value(await call("handle-invoice-paid",event,public=True,permissions=granted))
        assert value(await call("list-records"))["total"] == 0
        assert value(await call("list-sources"))["data"][0]["amountmade"] == 10
        assert handler.call_count == 2
        # A normal paid event dispatches immediately, with no polling or owner action.
        result = value(await call("create-payment",{**req, "submission":"2"*32},public=True))
        invoice, invoice_data, binding = created[-1]
        event.update(paymentHash=result["payment_hash"], extra=invoice_data.extra,
                     payment={"extension_context":binding.model_dump(mode="json")})
        for _ in range(2):
            value(await call("handle-invoice-paid",event,public=True,permissions=granted))
        assert value(await call("list-records"))["data"][0]["webhook_status"] == "delivered"
        assert handler.call_count == 3
        try:
            response = await call("list-sources",permissions=[])
            assert response.get("ok") is False
        except PermissionError:
            pass
        # Exercise core's owner lock through the outer dispatcher, including
        # simultaneous public requests and a concurrent event/owner recovery.
        installed = SimpleNamespace(permissions=granted, wasm_runtime_limits={})
        module = "lnbits.core.wasm_ext.wasm.invoke."
        stack.enter_context(patch(module+"_get_registered_extension", return_value=extension))
        stack.enter_context(patch(module+"_active_installed_extension", AsyncMock(return_value=installed)))
        for operation in ("ensure_wasm_invocation_monitoring_ready", "create_wasm_invocation", "update_wasm_invocation"):
            stack.enter_context(patch("lnbits.core.services.extensions."+operation, AsyncMock()))

        async def submit():
            return value(await invoke_wasm_extension_export(
                extension.id, "create-payment", {**req, "submission":"3"*32},
                context="event", owner_id=sha256s("alice"),
            ))

        async def lookup(payment_hash, incoming):
            invoice, _, binding = created[-1]
            assert incoming and payment_hash == invoice.checking_id
            return SimpleNamespace(
                is_in=True, payment_hash=payment_hash, extension=extension.id,
                wallet_id=wallet.id, extension_context=binding, amount=event["amount"],
                success=False, pending=True, failed=False
            )

        with patch("lnbits.core.crud.payments.get_standalone_payment", side_effect=lookup):
            first, second = await asyncio.gather(submit(), submit())
        assert first == second and len(created) == 3
        invoice, invoice_data, binding = created[-1]
        event.update(paymentHash=first["payment_hash"], extra=invoice_data.extra,
                     payment={"extension_context":binding.model_dump(mode="json")})
        settled.payment_hash, settled.extension_context = first["payment_hash"], binding
        with patch("lnbits.core.crud.payments.get_standalone_payment", AsyncMock(return_value=settled)):
            results = await asyncio.gather(
                invoke_wasm_extension_export(extension.id, "payment-status", {"attempt":first["attempt"]},
                                             context="event", owner_id=sha256s("alice")),
                invoke_wasm_extension_export(extension.id, "recover-payment", {"attempt":first["attempt"]},
                                             user=SimpleNamespace(id="alice")),
                invoke_wasm_extension_export(extension.id, "handle-invoice-paid", event,
                                             context="event", owner_id=sha256s("alice")),
            )
        assert all(value(r)["paid"] for r in results)
        assert value(await call("list-records"))["total"] == 2
        assert handler.call_count == 4
        print(f"{extension.id}: compiled component, SQLite schema, host permissions, two-owner isolation, recovery, simultaneous submissions and settlement, HTTPS policy, HTTP retries and deletion OK")
    await fake.cleanup()

try:
    asyncio.run(main())
finally:
    TEMP.cleanup()
