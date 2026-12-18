# LNTicket WASM

Charge a flat rate or a price per word for a private support ticket. This is the WASM version of [LNTicket](https://github.com/lnbits/lnticket). Its storage is separate from the Python extension. Existing Python records and URLs are not migrated.

## Installation

Use LNbits **1.8.0-rc1** with the WASM capabilities in [dev 8cb59c1](https://github.com/lnbits/lnbits/commit/8cb59c1d92a57280687e5729b7a15babe443eef2). Earlier builds labeled with the same version may lack invoice status, owner locks or storage transactions. Install `dist/lnticketwasm-0.1.0.zip` through WASM extension management. The GitHub source archive includes development scripts and is unsuitable for installation. Review the permissions and enable the extension for your account.

| Permission | Purpose |
| --- | --- |
| `ext.storage.read`, `ext.storage.write` | Owner-scoped forms, payment attempts, receipts and delivery state |
| `ext.storage.transaction` | Clear ticket data and hide its receipt in one transaction |
| `wallet.list` | Select a Lightning wallet that can receive payments |
| `wallet.create_invoice_public` | Create invoices for the wallet bound to a stored attempt |
| `wallet.invoice_status` | Read stored payment status for a matching attempt |
| `utils.basic` | Decode invoice amount and expiry |
| `http.request` | POST paid tickets to approved HTTPS origins only |

No spending grants or additional runtime services are required. The optional webhook needs a reachable public HTTPS receiver. Run one LNbits process per database so all writers share the same owner lock.

## Forms and tickets

Open `/ext/lnticketwasm` and select **New Form**. Pick a receiving wallet, name, optional description and positive whole-sat rate. Toggle **Charge flat rate** to charge once per message. Use the link or QR action to share `/ext/lnticketwasm/<id>`. Anyone with the link can see the form name, description and price.

The payer enters a name, optional email and a message of up to 16,000 characters. The server counts whitespace-separated words and computes the price. Closing and reopening the invoice for the same draft reuses the submission key. Canceling, changing the draft, reloading or letting the invoice expire can start a distinct submission. Check payment before starting over after an interrupted request.

Paid tickets appear in **Tickets**. Open a ticket for its full message, timestamp and webhook outcome. Copy the reply address to use it in your mail app. The sandbox restricts external application links. Export either table through LNbits' CSV confirmation dialog. Exports include all pages, subject to the 10,000 row and 1 MiB bridge limits. Protect exported files because forms contain webhook URLs and tickets contain contact data.

Deleting a ticket clears its private details from the attempt and receipt. Its hidden accounting receipt still counts towards revenue and prevents event replay. Deleting a form stops new payments and webhook deliveries for that form. Outstanding invoices can still settle.

## Settlement and recovery

An attempt snapshots the price, wallet and private message before invoice creation. Paid events use core's immutable payment binding and validate extension, source, payment hash, successful status and millisatoshi amount. Receipts are keyed by hash. Mutating payment operations, form changes, retries and ticket deletion share the host's per-owner lock. Invoice creation and storage cannot be one transaction. If a wallet call is interrupted, the same submission key cannot issue another invoice.

Polling checks the stored invoice status if no receipt exists. **Recover payments** (the sync icon above Tickets) checks outstanding attempts across all pages, including after the payer leaves. Core performs funding source reconciliation. The extension never contacts the Lightning backend directly. A payment missing from core or lacking its trusted binding cannot be recovered this way. The form totals scan is bounded at 20,000 receipts per form.

## Webhooks

In **Extension Permissions**, add the approved public HTTPS origin, for example `https://hooks.example.com`. The shipped grant has an empty allowlist. Add the full receiver URL in the form editor. For a custom package, run `node dev/scripts/configure-webhooks.mjs https://hooks.example.com` before `make package`. Core checks destinations, disallows credentials and private networks and does not follow redirects.

The receiving service gets a JSON POST with `form`, `name`, `email` and `content`. Deduplicate by the stable `X-LNbits-Ticket-ID` header. The receiver should return a 2xx response promptly. A lost response followed by a manual retry may repeat a delivery.

- The paid event sends immediately. When polling recovers payment first, delivery is **queued** until the event arrives or the owner runs **Recover payments**. This keeps webhook destinations and host errors out of public requests.
- **Delivered** means a 2xx response. **Failed** records a different status code. **Unconfirmed** means success could not be established, for example after a denied origin or timeout. Payment remains recorded in every case.
- A changed destination requires manual approval. A disabled or deleted form cannot send. Review the form URL and use **Retry webhook** to send to its current approved destination. Successfully delivered tickets cannot be sent again.

## API

Routes are under `/api/v1/ext/lnticketwasm`. Responses contain `{ok:true,data}` or `{ok:false,error}`. Management calls require a logged-in LNbits user. Lists have 25 rows per page and accept an `offset`.

| Method and path | Purpose |
| --- | --- |
| GET /wallets | List receiving wallets |
| GET /forms, POST /forms, PUT /forms/{id}, DELETE /forms/{id} | Manage forms |
| GET /records, DELETE /tickets/{id} | List paid tickets or delete one |
| GET /unsettled, POST /recover | List unresolved attempt IDs or check one with `{attempt}` |
| POST /tickets/{id}/webhook | Retry a delivery as the owner |
| GET /public/{id} | Read a public form |
| POST /public/{id}/payments | Supply `name`, optional `email`, `ltext` and `submission` |
| GET /payments/{attempt} | Read paid status only |

Generate a random 128-bit `submission` value as 32 lowercase hexadecimal characters per ticket. Reuse it for retries on that form with the same contact data and message. A successful response includes `attempt`, `payment_hash`, `payment_request`, `amount_msat`, `sats` and `expires_at`. An already settled retry returns `attempt` and `paid:true`.

## Build and verification

Use Node.js, an installed `@bytecodealliance/jco` (tested with 1.37.0), and the LNbits Python environment. For a standalone checkout, set `PYTHONPATH` to the target LNbits source root and `PYTHON` to its virtual environment's Python executable.

```sh
make check
make build JCO=/path/to/jco
make runtime-check
make package
(cd dist && shasum -a 256 -c lnticketwasm-0.1.0.zip.sha256)
```

The checks cover the domain, JavaScript syntax, manifest, WIT, SQLite migrations, compiled host calls, FakeWallet invoices, permission boundaries, duplicate submissions, recovery, delivery retries and deletion. The host test simulates wallet storage, DNS and HTTP transport. The runtime package excludes Python and development data.
