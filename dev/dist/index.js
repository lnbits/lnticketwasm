import {storageGet, storageSet, storageStartTransaction, storageCommitTransaction, storageRollbackTransaction, storageGetPaginated, createInvoicePublic, invoiceStatus, listUserWallets, randomId, now, httpRequest} from 'lnbits:extension/host'
import {listCurrencies as hostCurrencies, fiatToSats} from 'lnbits:extension/utils-currencies'
import {invoiceAmountMsat, invoiceExpiry} from 'lnbits:extension/utils-lightning'

function createHost() {
  return {
    get(table, id) { const r = storageGet({table, id}); return r.dataJson ? JSON.parse(r.dataJson) : null; },
    set(table, row, txId) { storageSet({table, dataJson:JSON.stringify(row), txId}); return row; },
    transaction(write) {
      const transaction = storageStartTransaction();
      try {
        write(transaction.txId);
      } catch (error) {
        storageRollbackTransaction(transaction);
        throw error;
      }
      storageCommitTransaction(transaction);
    },
    page(table, filters = {}, offset = 0, limit = 1000) {
      const r = storageGetPaginated({table, filtersJson:JSON.stringify(filters), search:'', searchFields:[], sortBy:'id', descending:false, limit, offset});
      return {rows:JSON.parse(r.rowsJson), total:Number(r.total)};
    },
    wallets() {
      return listUserWallets().wallets.filter(w =>
        w.receivingReady && ['lightning', 'lightning-shared'].includes(w.walletType));
    },
    currencies() { return ['sats', ...hostCurrencies().currencies.filter(x => x !== 'sat' && x !== 'sats')]; },
    fiat(amount, currency) { return Number(fiatToSats({amount, currency}).amountSat); },
    id() { return randomId({prefix:'r'}).id; },
    now() { return Number(now().timestamp); },
    invoiceStatus(paymentHash, sourceId) { return invoiceStatus({paymentHash, sourceId}); },
    invoice(sourceId, amount, memo, metadata) {
      const r = createInvoicePublic({sourceId, amount, currency:'sat', memo, extra:[]});
      return {payment_hash:r.paymentHash, payment_request:r.paymentRequest, checking_id:r.checkingId,
        amount_msat:Number(invoiceAmountMsat({bolt11:r.paymentRequest}).amountMsat),
        expires_at:Number(invoiceExpiry({bolt11:r.paymentRequest}).expiresAt)};
    },
    post(url, body, id) { return httpRequest({method:'POST',url,headers:[['Content-Type','application/json'],['X-LNbits-Ticket-ID',id]],body:JSON.stringify(body)}).statusCode; }
  };
}

const EXTENSION = 'lnticketwasm';
const KIND = 'lnticket';

function createDomain(host) {
  function fail(message) { const e = new Error(message); e.public = true; throw e; }
  function text(value, label, max = 512, required = true) {
    if (value == null && !required) return '';
    if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(`Invalid ${label}.`);
    return value.trim();
  }
  function integer(value, label, min = 1, max = 100000000000) {
    const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) fail(`Invalid ${label}.`);
    return n;
  }
  function money(value) {
    const s = String(value);
    if (!/^\d+(\.\d{1,2})?$/.test(s)) fail('Amounts must have at most two decimal places.');
    const [whole, fraction = ''] = s.split('.');
    return integer(Number(whole) * 100 + Number(fraction.padEnd(2, '0')), 'item price');
  }
  function row(table, id) {
    const value = host.get(table, text(id, 'ID', 160));
    if (!value) fail('Record not found.');
    return {...JSON.parse(value.data), id:value.id, ...(value.wallet ? {wallet:value.wallet} : {}), ...(value.source_id ? {source_id:value.source_id} : {}), ...(table === 'sources' ? {deleted:value.deleted} : {})};
  }
  function save(table, value, txId) {
    const record = {id:value.id, data:JSON.stringify(value)};
    if (table === 'sources' || table === 'attempts') record.wallet = value.wallet;
    if (table === 'attempts' || table === 'receipts') record.source_id = value.source_id;
    if (table === 'receipts') record.hidden = value.hidden === true;
    if (table === 'sources') record.deleted = value.deleted === true;
    if (table === 'attempts') record.submission = value.submission || '';
    host.set(table, record, txId);
    return value;
  }
  function all(table, filters = {}) {
    const result = [];
    for (let offset = 0; offset < 20000; offset += 1000) {
      const page = host.page(table, filters, offset, 1000);
      result.push(...page.rows.map(r => ({...JSON.parse(r.data), id:r.id})));
      if (offset + page.rows.length >= page.total) return result;
      if (!page.rows.length) break;
    }
    fail('Too many records for one request. Narrow the selection.');
  }
  function ownedWallet(id) {
    id = text(id, 'wallet', 128);
    if (!host.wallets().some(w => w.id === id)) fail('Not your wallet.');
    return id;
  }
  function source(id, allowDeleted = false) {
    const s = row('sources', id);
    if (s.deleted && !allowDeleted) fail('Record not found.');
    return s;
  }
  function receipts(id) { return all('receipts', id ? {source_id:id} : {}); }
  function totalPaid(id) {
    return receipts(id).reduce((sum, r) => integer(sum + r.credit, 'payment total', 0), 0);
  }
  function enriched(s) {
    if (KIND === 'lnticket') return {...s, amountmade:totalPaid(s.id)};
    if (KIND === 'invoices') {
      const payments = totalPaid(s.id);
      return {...s, payments, status:payments >= s.total ? 'paid' : s.status, remaining:Math.max(0, s.total - payments)};
    }
    return s;
  }
  function origin(value) {
    const s = text(value, 'public base URL', 512);
    if (!/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(s)) fail('Use a public HTTP(S) origin without a path.');
    return s;
  }
  
  function validateSource(r) {
    const webhook = text(r.webhook, 'webhook URL', 2048, false);
    if (webhook) {
      // Core enforces approved origins, DNS pinning and private address restrictions.
      const match = /^https:\/\/([^\/:?#@\\\s]+)(?::(\d{1,5}))?(?:[/?][^#\\\s]*)?$/i.exec(webhook);
      if (!match || /[\u0000-\u001f\u007f]/.test(webhook) ||
          (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535)) ||
          !match[1].includes('.') || match[1].length > 253 ||
          match[1].split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
          /(?:^|\.)(?:localhost|local|internal)$/i.test(match[1]) ||
          /^(?:0|127|10|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(match[1])) {
        fail('Use a public HTTPS webhook without credentials or a fragment.');
      }
    }
    return {name:text(r.name,'name'), description:text(r.description,'description',4000,false),
      amount:integer(r.amount,'price',1,100000000), flatrate:r.flatrate === true || r.flatrate === 1, webhook};
  }
  function publicSource(s) { return {id:s.id, name:s.name, description:s.description, amount:s.amount, flatrate:s.flatrate}; }
  function paymentMemo(s) { return `Ticket: ${s.name}`.slice(0,512); }
  function paymentDetails(s,r) {
    const ltext = text(r.ltext,'message',16000);
    const count = ltext.split(/\s+/u).length;
    const sats = integer(s.flatrate ? s.amount : s.amount * count,'ticket price');
    return {sats,credit:sats,data:{name:text(r.name,'name',200),email:text(r.email,'email',320,false),ltext,webhook:s.webhook}};
  }


  function paymentResponse(attempt) {
    const {id, payment_hash, payment_request, sats, expires_at, amount_msat} = attempt;
    return {attempt:id, payment_hash, payment_request, sats, expires_at, amount_msat};
  }
  function begin(s, request) {
    const details = paymentDetails(s, request);
    const submission = text(request.submission, 'submission key', 32);
    if (!/^[a-f0-9]{32}$/.test(submission)) fail('Invalid submission key.');
    // create-payment runs under the same owner lock as settlement and deletion.
    // The client key is independent of the public status ID and cannot choose a row ID.
    const previous = host.page('attempts', {source_id:s.id, submission}, 0, 1).rows[0];
    if (previous) {
      const attempt = JSON.parse(previous.data);
      if (['name','email','ltext'].some(k => attempt.details[k] !== details.data[k])) {
        fail('This submission key was already used for another ticket.');
      }
      if (!attempt.payment_request) fail('Invoice creation was interrupted. Check payment before starting a new ticket.');
      if (recover(attempt)) return {attempt:attempt.id, paid:true};
      if (attempt.wallet !== s.wallet || attempt.sats !== details.sats ||
          attempt.details.webhook !== s.webhook) fail('The form changed. Check payment before starting a new ticket.');
      return paymentResponse(attempt);
    }
    const id = host.id();
    const attempt = {id, submission, source_id:s.id, wallet:s.wallet, credit:details.credit, sats:details.sats,
      amount_msat:integer(details.sats * 1000, 'invoice amount'), time:host.now(), details:details.data,
      payment_hash:'', payment_request:'', expires_at:0};
    save('attempts', attempt);
    const invoice = host.invoice(id, details.sats, paymentMemo(s));
    if (invoice.amount_msat !== attempt.amount_msat) fail('The returned invoice amount does not match the requested price.');
    return paymentResponse(save('attempts', {...attempt, ...invoice}));
  }
  function recordEvent(event) {
    const extra = event.extra || {};
    if (event.extension !== EXTENSION || event.status !== 'success' || event.pending !== false || !extra.source_id) fail('Invalid settlement event.');
    const attempt = row('attempts', extra.source_id);
    const hash = text(event.paymentHash, 'payment hash', 128);
    if (!/^[a-f0-9]{64}$/i.test(hash) || Number(event.amount) !== attempt.amount_msat) fail('Settlement does not match the invoice.');
    if (attempt.payment_hash && attempt.payment_hash !== hash) fail('Settlement does not match the invoice.');
    // Core authenticates extension_context, including the original source wallet.
    const binding = event.payment?.extension_context;
    if (binding && (binding.source_id !== attempt.id || binding.extension_id !== EXTENSION || binding.wallet_id !== event.walletId)) fail('Invalid payment binding.');
    if (!binding && event.walletId !== attempt.wallet) fail('Settlement wallet does not match.');
    return recordReceipt(attempt, hash, true);
  }
  function recover(attempt, dispatch = false) {
    const hash = attempt.payment_hash;
    if (!hash) return false;
    const saved = host.get('receipts', hash);
    if (saved) {
      const receipt = JSON.parse(saved.data);
      if (receipt.attempt !== attempt.id) fail('Payment binding mismatch.');
      if (dispatch && awaitingDelivery(receipt)) deliver(receipt, attempt.details);
      return true;
    }
    // The host checks owner, wallet, extension, hash and the attempt's source ID.
    const status = host.invoiceStatus(hash, attempt.id);
    if (Number(status.amountMsat) !== attempt.amount_msat) fail('Payment amount mismatch.');
    if (!status.paid || status.pending || status.failed) return false;
    recordReceipt(attempt, hash, dispatch);
    return true;
  }
  function awaitingDelivery(receipt) {
    return receipt.webhook_requested && !receipt.hidden && !host.get('deliveries', receipt.id);
  }
  function recordReceipt(attempt, hash, dispatch) {
    const existing = host.get('receipts', hash);
    let receipt;
    if (existing) {
      receipt = JSON.parse(existing.data);
      if (receipt.attempt !== attempt.id) fail('Payment binding mismatch.');
    } else {
      receipt = {id:hash, source_id:attempt.source_id, attempt:attempt.id, wallet:attempt.wallet,
        credit:attempt.credit, sats:attempt.sats, amount_msat:attempt.amount_msat, time:host.now(),
        paid:true, webhook_requested:!!attempt.details.webhook};
      save('receipts', receipt);
    }
    // Permission errors may name the denied origin. Never dispatch from public APIs.
    if (dispatch && awaitingDelivery(receipt)) deliver(receipt, attempt.details);
    return {paid:true, payment_hash:hash};
  }
  function deliver(receipt, details, retry = false) {
    if (receipt.hidden) fail('Ticket was deleted.');
    const previous = host.get('deliveries', receipt.id);
    const last = previous && JSON.parse(previous.data);
    if (last?.status === 'delivered') return {status:'delivered'};
    if (!details.webhook) return {status:'not-configured'};
    const form = source(receipt.source_id, true);
    // Never use a revoked destination. Only the owner may redirect a failed delivery.
    if (form.deleted || !form.webhook) return {status:'disabled'};
    if (!retry && form.webhook !== details.webhook) return {status:'changed'};
    // Host rejections and network timeouts can trap the guest without a JS exception.
    // Save an indeterminate outcome first, after the durable receipt.
    const delivery = {id:receipt.id, attempts:(last?.attempts || 0) + 1, time:host.now(), status:'unconfirmed'};
    save('deliveries', delivery);
    const code = host.post(form.webhook, {
      form:receipt.source_id, name:details.name, email:details.email, content:details.ltext
    }, receipt.id);
    const status = code >= 200 && code < 300 ? 'delivered' : 'failed';
    save('deliveries', {...delivery, code, status});
    return {status, code};
  }
  return {
    listWallets() { return host.wallets(); },
    listCurrencies() { return host.currencies(); },
    listSources(request = {}) {
      const offset = integer(request.offset ?? 0, 'offset', 0);
      const page = host.page('sources', {deleted:false}, offset, 25);
      return {data:page.rows.map(r => enriched({...JSON.parse(r.data), id:r.id})), total:page.total};
    },
    createSource(request) {
      const s = validateSource(request);
      return save('sources', {...s, id:host.id(), wallet:ownedWallet(request.wallet), time:host.now(), deleted:false});
    },
    updateSource(request) {
      const previous = source(request.id);
      const next = validateSource(request);
      return save('sources', {...previous, ...next, wallet:ownedWallet(request.wallet), id:previous.id});
    },
    deleteSource(request) {
      const s = source(request.id);
      // Preserve outstanding invoice bindings, but remove the public page and dashboard entry.
      save('sources', {...s, deleted:true});
      return {status:true};
    },
    getPublic(request) { return publicSource(source(request.id)); },
    createPayment(request) { return begin(source(request.id), request); },
    paymentStatus(request) {
      const attempt = row('attempts', request.attempt);
      if (attempt.payment_hash) return {paid:recover(attempt)};
      // An event can arrive before invoice creation returns its hash.
      return {paid:receipts(attempt.source_id).some(r => r.attempt === attempt.id)};
    },
    recoverPayment(request) {
      return {paid:recover(row('attempts', request.attempt), true)};
    },
    listUnsettled(request = {}) {
      // Return IDs only. Each status lookup has a separate host budget so one
      // unavailable payment or webhook cannot block the rest of the scan.
      const offset = integer(request.offset ?? 0, 'offset', 0);
      const page = host.page('attempts', {}, offset, 25);
      const attempts = page.rows.filter(r => {
        const {payment_hash} = JSON.parse(r.data);
        if (!payment_hash) return false;
        const saved = host.get('receipts', payment_hash);
        return !saved || awaitingDelivery(JSON.parse(saved.data));
      });
      return {data:attempts.map(r => r.id), total:page.total};
    },
    listRecords(request = {}) {
      const offset = integer(request.offset ?? 0, 'offset', 0);
      const forms = new Map();
      const page = host.page('receipts', {hidden:false, ...(request.source ? {source_id:text(request.source,'source ID',160)} : {})}, offset, 25);
      return {data:page.rows.map(r => {
        const v = JSON.parse(r.data);
        const {name, email, ltext, webhook} = row('attempts',v.attempt).details;
        const saved = host.get('deliveries', v.id);
        const delivery = saved && JSON.parse(saved.data);
        let status = delivery?.status || (v.webhook_requested ? 'queued' : webhook ? 'unconfirmed' : 'not-configured');
        if (webhook && status !== 'delivered') {
          if (!forms.has(v.source_id)) forms.set(v.source_id, source(v.source_id, true));
          const form = forms.get(v.source_id);
          if (form.deleted || !form.webhook) status = 'disabled';
          else if (!delivery && form.webhook !== webhook) status = 'changed';
        }
        return {id:v.id, name, email, ltext, form:v.source_id, wallet:v.wallet, paid:true,
          time:v.time, sats:v.sats, webhook_status:status, webhook_code:delivery?.code,
          webhook_attempts:delivery?.attempts || 0, webhook_time:delivery?.time};
      }), total:page.total};
    },
    deleteRecord(request) {
      const r = row('receipts', request.id);
      const attempt = row('attempts', r.attempt);
      // The owner lock excludes all other writers while the two updates commit.
      host.transaction(txId => {
        save('receipts', {...r, hidden:true, details:{}}, txId);
        save('attempts', {...attempt, details:{}}, txId);
      });
      return {status:true};
    },
    retryWebhook(request) {
      const receipt = row('receipts', request.id);
      return deliver(receipt, row('attempts', receipt.attempt).details, true);
    },
    handleInvoicePaid:recordEvent,
    lnurlPay(request) {
      const s = source(request.id);
      return {tag:'payRequest', callback:`${s.base_url}/api/v1/ext/${EXTENSION}/lnurl/paycb/${s.id}`,
        minSendable:s.lnurlpayamount * 1000, maxSendable:s.lnurlpayamount * 1000, metadata:metadata(s)};
    },
    lnurlCallback(request) {
      const s = source(request.id);
      if (integer(request.amount, 'LNURL amount') !== s.lnurlpayamount * 1000) fail('Amount does not match the Eightball price.');
      return begin(s, request, true);
    }
  };
}

const domain = createDomain(createHost())
function run(op, raw, lnurl = false) {
  try {
    const request = JSON.parse(raw || '{}');
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid request.');
    const data = domain[op](request);
    return JSON.stringify(lnurl ? data : {ok:true, data});
  } catch (error) {
    const message = error.public === true ? error.message : 'The request could not be completed.';
    return JSON.stringify(lnurl ? {status:'ERROR', reason:message} : {ok:false, error:message});
  }
}
export function listWallets(request) { return run('listWallets', request, false); }
export function listCurrencies(request) { return run('listCurrencies', request, false); }
export function listSources(request) { return run('listSources', request, false); }
export function createSource(request) { return run('createSource', request, false); }
export function updateSource(request) { return run('updateSource', request, false); }
export function deleteSource(request) { return run('deleteSource', request, false); }
export function getPublic(request) { return run('getPublic', request, false); }
export function createPayment(request) { return run('createPayment', request, false); }
export function paymentStatus(request) { return run('paymentStatus', request, false); }
export function recoverPayment(request) { return run('recoverPayment', request); }
export function listUnsettled(request) { return run('listUnsettled', request); }
export function listRecords(request) { return run('listRecords', request, false); }
export function deleteRecord(request) { return run('deleteRecord', request, false); }
export function retryWebhook(request) { return run('retryWebhook', request, false); }
export function handleInvoicePaid(request) { return run('handleInvoicePaid', request, false); }
