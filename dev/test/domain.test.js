import test from 'node:test';
import assert from 'node:assert/strict';
import {createDomain} from '../src/domain.js';
const kind='lnticket';
const ext=kind+'wasm';
function fixture() {
  const tables=new Map();let owner='alice',counter=0;const invoices=[];const posts=[];
  const h={
    transaction(fn){fn("test");},
    get(t,id){return structuredClone(tables.get(`${owner}/${t}/${id}`)||null);},
    set(t,r){tables.set(`${owner}/${t}/${r.id}`,structuredClone(r));},
    page(t,filters={},offset=0,limit=1000){const all=[...tables.entries()].filter(([k,r])=>k.startsWith(`${owner}/${t}/`)&&Object.entries(filters).every(([f,v])=>r[f]===v)).map(([,r])=>structuredClone(r)).sort((a,b)=>a.id.localeCompare(b.id));return {rows:all.slice(offset,offset+limit),total:all.length};},
    wallets(){return [{id:owner+'-wallet',name:owner}];},
    currencies(){return ['sats','USD'];},fiat(amount){return Math.round(amount*1000);},id(){return `r${++counter}`;},now(){return 1700000000;},
    invoice(sourceId,amount,memo,metadata){const payment_hash=String(++counter).padStart(64,'0');const p={payment_hash,payment_request:'bolt11',checking_id:payment_hash,amount_msat:amount*1000,expires_at:1700003600};invoices.push({sourceId,amount,memo,metadata,...p});if(h.duringInvoice)h.duringInvoice(invoices.at(-1));return p;},
    invoiceStatus(hash,id){
      const invoice=invoices.find(i=>i.payment_hash===hash && i.sourceId===id);
      assert.ok(invoice);
      return {paid:false,pending:true,failed:false,amountMsat:BigInt(invoice.amount_msat),...h.status};
    },
    post(url,body,id){posts.push({url,body,id});return h.httpStatus??200;}
  };
  const domain=createDomain(h);
  const data=kind==='lnticket'?{name:'Help',description:'Ask me',amount:5,flatrate:false,webhook:''}:kind==='eightball'?{name:'Fortune ⚡',description:'Ask',wordlist:'Yes\nNo\nMaybe',lnurlpayamount:10,base_url:'https://example.com'}:{currency:'USD',status:'open',company_name:'Shop',items:[{description:'Work',amount:'12.34',quantity:2}]};
  const create=()=>domain.createSource({...data,wallet:owner+'-wallet'});
  const request=source=>kind==='lnticket'?{id:source.id,submission:'a'.repeat(32),name:'Buyer',email:'a@example.com',ltext:'two words',sats:1}:kind==='invoices'?{id:source.id,famount:500}:{id:source.id};
  const event=invoice=>({extension:ext,status:'success',pending:false,paymentHash:invoice.payment_hash,walletId:owner+'-wallet',amount:invoice.amount_msat,extra:{source_id:invoice.sourceId}});
  return {h,domain,data,create,request,event,invoices,posts,tables,owner(value){owner=value;}};
}
test('CRUD, owner isolation, public projection and wallet ownership',()=>{
 const f=fixture(),s=f.create();assert.equal(f.domain.listSources().total,1);
 assert.throws(()=>f.domain.createSource({...f.data,wallet:'bob-wallet'}),/Not your wallet/);
 const pub=f.domain.getPublic({id:s.id});assert.equal('wallet' in pub,false);assert.equal('wordlist' in pub,false);assert.equal('webhook' in pub,false);
 f.owner('bob');assert.equal(f.domain.listSources().total,0);assert.throws(()=>f.domain.updateSource({...f.data,id:s.id,wallet:'bob-wallet'}),/not found/);assert.throws(()=>f.domain.deleteSource({id:s.id}),/not found/);
 f.owner('alice');f.domain.deleteSource({id:s.id});assert.equal(f.domain.listSources().total,0);assert.throws(()=>f.domain.getPublic({id:s.id}),/not found/);
});
test('payments bind to a stored price; duplicate events count once',()=>{
 const f=fixture(),s=f.create(),payment=f.domain.createPayment(f.request(s)),invoice=f.invoices[0];
 assert.equal(f.domain.paymentStatus({attempt:payment.attempt}).paid,false);
 const e=f.event(invoice);f.domain.handleInvoicePaid(e);f.domain.handleInvoicePaid(e);
 assert.equal(f.domain.listRecords().total,1);assert.equal(f.domain.paymentStatus({attempt:payment.attempt}).paid,true);
 if(kind==='lnticket'){assert.equal(invoice.amount,10);assert.equal(f.domain.listSources().data[0].amountmade,10);}
 if(kind==='invoices'){assert.equal(invoice.amount,5000);assert.equal(f.domain.getPublic({id:s.id}).payments,500);}
});
test('reject forged settlement status, amount, hash, source and wallet',()=>{
 const f=fixture(),s=f.create();f.domain.createPayment(f.request(s));const e=f.event(f.invoices[0]);
 for(const patch of [{status:'pending'},{pending:true},{amount:1},{extension:'other'},{walletId:'bob-wallet'},{paymentHash:'a'.repeat(64)},{extra:{source_id:'missing'}}]) assert.throws(()=>f.domain.handleInvoicePaid({...e,...patch}));
 assert.equal(f.domain.listRecords().total,0);
});
test('settlement arriving before invoice return and after source deletion is retained',()=>{
 const f=fixture(),s=f.create();f.h.duringInvoice=i=>f.domain.handleInvoicePaid(f.event(i));
 const p=f.domain.createPayment(f.request(s));assert.equal(f.domain.paymentStatus({attempt:p.attempt}).paid,true);
 f.domain.deleteSource({id:s.id});f.domain.handleInvoicePaid(f.event(f.invoices[0]));assert.equal(f.domain.listRecords().total,1);
});
test('failure after invoice creation does not erase an early settlement',()=>{
 const f=fixture(),s=f.create();f.h.duringInvoice=i=>{f.domain.handleInvoicePaid(f.event(i));throw new Error('timeout');};
 assert.throws(()=>f.domain.createPayment(f.request(s)),/timeout/);assert.equal(f.domain.listRecords().total,1);
});
if(kind==='lnticket') {
 test('flat/per-word price and webhook privacy, failure, retry and deduplication',()=>{
  const f=fixture();const s=f.domain.createSource({...f.data,wallet:'alice-wallet',amount:21,flatrate:true,webhook:'https://hooks.example.com/ticket'});
  f.domain.createPayment(f.request(s));assert.equal(f.invoices[0].amount,21);f.h.httpStatus=500;
  f.domain.handleInvoicePaid(f.event(f.invoices[0]));let r=f.domain.listRecords().data[0];assert.equal(r.webhook_status,'failed');
  f.h.httpStatus=200;f.domain.retryWebhook({id:r.id});f.domain.handleInvoicePaid(f.event(f.invoices[0]));assert.equal(f.posts.length,2);assert.equal(f.posts[0].id,r.id);assert.deepEqual(Object.keys(f.posts[0].body),['form','name','email','content']);
  f.domain.deleteRecord({id:r.id});f.domain.handleInvoicePaid(f.event(f.invoices[0]));assert.equal(f.domain.listRecords().data.length,0);assert.equal(f.domain.listSources().data[0].amountmade,21);
 });
 test('message limits and empty messages are rejected before payment creation',()=>{const f=fixture(),s=f.create();for(const ltext of ['   ','x'.repeat(16001)])assert.throws(()=>f.domain.createPayment({...f.request(s),ltext}));assert.equal(f.invoices.length,0);});
}
if(kind==='eightball') {
 test('LNURL metadata is exactly bound to the invoice and callback enforces millisatoshis',()=>{
  const f=fixture(),s=f.create(),discovery=f.domain.lnurlPay({id:s.id});assert.equal(discovery.minSendable,10000);
  assert.throws(()=>f.domain.lnurlCallback({id:s.id,amount:9999}),/Amount/);
  const result=f.domain.lnurlCallback({id:s.id,amount:'10000'});assert.equal(f.invoices[0].metadata,discovery.metadata);assert.equal(result.successAction.tag,'message');assert.ok(s.wordlist.split('\n').includes(result.successAction.message));
  assert.equal(discovery.callback,`https://example.com/api/v1/ext/${ext}/lnurl/paycb/${s.id}`);
 });
 test('word list limits and origin injection rejected',()=>{const f=fixture();for(const patch of [{wordlist:''},{wordlist:'x'.repeat(145)},{base_url:'https://example.com@evil.com'}])assert.throws(()=>f.domain.createSource({...f.data,wallet:'alice-wallet',...patch}));});
}
if(kind==='invoices') {
 test('decimal arithmetic, multiple partial settlements, full payment and status gating',()=>{
  const f=fixture(),s=f.create();assert.equal(s.total,2468);
  for(const famount of [500,1968]){f.domain.createPayment({id:s.id,famount});f.domain.handleInvoicePaid(f.event(f.invoices.at(-1)));}
  const p=f.domain.getPublic({id:s.id});assert.equal(p.payments,2468);assert.equal(p.status,'paid');assert.equal(p.remaining,0);assert.throws(()=>f.domain.createPayment({id:s.id,famount:1}),/not open/);
  for(const status of ['draft','canceled']){const other=f.domain.createSource({...f.data,wallet:'alice-wallet',status});assert.throws(()=>f.domain.createPayment({id:other.id,famount:1}),/not open/);}
 });
 test('sats use sats; fiat uses minor units; invalid and excess amounts rejected',()=>{
  const f=fixture(),s=f.domain.createSource({...f.data,wallet:'alice-wallet',currency:'sats',items:[{description:'Item',amount:21,quantity:2}]});assert.equal(s.total,42);
  f.domain.createPayment({id:s.id,famount:21});assert.equal(f.invoices[0].amount,21);
  for(const famount of [0,-1,43,1.5])assert.throws(()=>f.domain.createPayment({id:s.id,famount}));
  assert.throws(()=>f.domain.createSource({...f.data,wallet:'alice-wallet',items:[{description:'Item',amount:'0.001',quantity:1}]}));
 });
 test('concurrent invoices retain both actual receipts, including overpayment',()=>{
  const f=fixture(),s=f.create();for(let i=0;i<2;i++)f.domain.createPayment({id:s.id,famount:2468});
  for(const invoice of f.invoices)f.domain.handleInvoicePaid(f.event(invoice));
  const p=f.domain.getPublic({id:s.id});assert.equal(p.payments,4936);assert.equal(p.remaining,0);
 });
}

test('missed event recovers only the stored, fully settled amount and tolerates replay',()=>{
  const f=fixture(), source=f.create();
  const payment=f.domain.createPayment(f.request(source));
  const status=()=>f.domain.paymentStatus({attempt:payment.attempt,paid:true,payment_hash:'x'});
  for(const flags of [{paid:true,pending:true},{paid:true,pending:false,failed:true},{paid:false,pending:false}]) {
    f.h.status=flags;
    assert.equal(status().paid,false);
  }
  f.h.status={paid:true,pending:false,amountMsat:1n};
  assert.throws(status,/amount mismatch/);
  assert.equal(f.domain.listRecords().total,0);
  f.h.status={paid:true,pending:false};
  assert.equal(status().paid,true);
  f.domain.handleInvoicePaid(f.event(f.invoices[0]));
  assert.equal(status().paid,true);
  assert.equal(f.domain.listRecords().total,1);
});

test('polling and paid event deliver a recovered ticket once, deletion disables retries',()=>{
  const f=fixture();
  const s=f.domain.createSource({...f.data,wallet:'alice-wallet',webhook:'https://hooks.example.com/ticket'});
  const p=f.domain.createPayment(f.request(s));
  f.h.status={paid:true,pending:false};
  assert.equal(f.domain.paymentStatus({attempt:p.attempt}).paid,true);
  assert.equal(f.posts.length,0);
  assert.equal(f.domain.listRecords().data[0].webhook_status,'queued');
  f.domain.handleInvoicePaid(f.event(f.invoices[0]));
  assert.equal(f.posts.length,1);
  f.domain.deleteRecord({id:p.payment_hash});
  assert.throws(()=>f.domain.retryWebhook({id:p.payment_hash}),/deleted/);
  assert.equal(f.posts.length,1);
});

test('one submission key survives duplicates, changed payloads, and payment', () => {
  const f = fixture()
  const form = f.create()
  const request = f.request(form)
  for (const submission of [undefined, '', 'not-a-key', 'a'.repeat(33)]) {
    assert.throws(() => f.domain.createPayment({...request, submission}), /submission key/)
  }
  const first = f.domain.createPayment(request)
  assert.deepEqual(f.domain.createPayment({...request, sats:999}), first)
  for (const key of ['name','email','ltext']) {
    assert.throws(() => f.domain.createPayment({...request, [key]:'changed'}), /already used/)
  }
  f.domain.handleInvoicePaid(f.event(f.invoices[0]))
  assert.deepEqual(f.domain.createPayment(request), {attempt:first.attempt, paid:true})
  assert.equal(f.invoices.length, 1)
  assert.equal('submission' in first, false)
  assert.equal('checking_id' in first, false)
  const other = f.domain.createPayment({...request, submission:'b'.repeat(32)})
  assert.notEqual(other.attempt, first.attempt)
  assert.equal(f.invoices.length, 2)
})

test('interrupted invoice creation cannot issue another invoice on retry', () => {
  const f = fixture()
  const request = f.request(f.create())
  f.h.duringInvoice = () => { throw new Error('timeout') }
  assert.throws(() => f.domain.createPayment(request), /timeout/)
  assert.throws(() => f.domain.createPayment(request), /interrupted/)
  assert.equal(f.invoices.length, 1)
})

test('owner can page through attempts and recover paid tickets even after form deletion', () => {
  const f = fixture()
  const form = f.create()
  const attempts = []
  for (let i=0; i<26; ++i) {
    attempts.push(f.domain.createPayment({...f.request(form), submission:i.toString(16).padStart(32,'0')}))
  }
  f.domain.deleteSource({id:form.id})
  assert.equal(f.domain.listUnsettled().data.length, 25)
  assert.equal(f.domain.listUnsettled({offset:25}).data.length, 1)
  f.owner('bob')
  assert.deepEqual(f.domain.listUnsettled(), {data:[], total:0})
  assert.throws(() => f.domain.paymentStatus(attempts[0]), /not found/)
  f.owner('alice')
  f.h.status = {paid:true, pending:false}
  for (const attempt of attempts) assert.deepEqual(f.domain.paymentStatus(attempt), {paid:true})
  assert.equal(f.domain.listRecords().total, 26)
  assert.equal(f.domain.listRecords({offset:25}).data.length, 1)
  assert.deepEqual(f.domain.listUnsettled().data, [])
})

test('public recovery cannot dispatch or reveal webhook errors, owner recovery sends once', () => {
  const f = fixture()
  const form = f.domain.createSource({...f.data, wallet:'alice-wallet', webhook:'https://example.org/hook'})
  const req = f.request(form)
  const p = f.domain.createPayment(req)
  f.h.status = {paid:true, pending:false}
  assert.deepEqual(f.domain.paymentStatus({...p, dispatch:true}), {paid:true})
  assert.deepEqual(f.domain.createPayment(req), {attempt:p.attempt, paid:true})
  assert.deepEqual(f.domain.listUnsettled().data, [p.attempt])
  assert.equal(f.posts.length, 0)
  f.owner('bob')
  assert.throws(() => f.domain.recoverPayment(p), /not found/)
  f.owner('alice')
  assert.deepEqual(f.domain.recoverPayment(p), {paid:true})
  f.domain.handleInvoicePaid(f.event(f.invoices[0]))
  f.domain.recoverPayment(p)
  assert.equal(f.posts.length, 1)
  assert.deepEqual(f.domain.listUnsettled().data, [])
})

test('webhook validation rejects unsafe or malformed targets', () => {
  const f = fixture()
  for (const webhook of ['http://example.org','https://localhost','https://127.0.0.1',
      'https://192.168.10.1/test','https://user:pass@example.org','https://example.org:99999',
      'https://example.org/x#frag','https://example.org\\@evil.com','https://example.org/a b']) {
    assert.throws(() => f.domain.createSource({...f.data, wallet:'alice-wallet',webhook}), /HTTPS/)
  }
  f.domain.createSource({...f.data,wallet:'alice-wallet',webhook:'https://example.org:8443/path?q=foo'})
})

test('HTTP traps do not erase a paid ticket or cause automatic duplicate sends', () => {
  const f = fixture()
  const form = f.domain.createSource({...f.data, wallet:'alice-wallet', webhook:'https://example.org/hook'})
  const p = f.domain.createPayment(f.request(form))
  const send = f.h.post
  f.h.post = () => { throw Error('host trap') }
  assert.throws(() => f.domain.handleInvoicePaid(f.event(f.invoices[0])), /trap/)
  f.h.post = send
  f.domain.handleInvoicePaid(f.event(f.invoices[0]))
  assert.deepEqual(f.domain.paymentStatus(p), {paid:true})
  const ticket = f.domain.listRecords().data[0]
  assert.equal(ticket.webhook_status, 'unconfirmed')
  assert.equal(ticket.webhook_attempts, 1)
  assert.equal(f.posts.length, 0)
  assert.equal(f.domain.retryWebhook(ticket).status, 'delivered')
  f.domain.retryWebhook(ticket)
  assert.equal(f.posts.length, 1)
  assert.equal(f.domain.listRecords().data[0].webhook_attempts, 2)
})

test('webhook changes require explicit retry, disabling a form prevents delivery', () => {
  const f = fixture()
  const form = f.domain.createSource({...f.data, wallet:'alice-wallet', webhook:'https://example.org/old'})
  const p = f.domain.createPayment(f.request(form))
  const changed = f.domain.updateSource({...form,webhook:'https://example.org/new'})
  f.domain.handleInvoicePaid(f.event(f.invoices[0]))
  assert.equal(f.domain.listRecords().data[0].webhook_status, 'changed')
  assert.equal(f.posts.length, 0)
  f.domain.retryWebhook({id:p.payment_hash})
  assert.equal(f.posts[0].url, changed.webhook)
  const next = f.domain.createPayment({...f.request(form), submission:'f'.repeat(32)})
  f.domain.deleteSource({id:form.id})
  f.domain.handleInvoicePaid(f.event(f.invoices[1]))
  assert.equal(f.domain.retryWebhook({id:next.payment_hash}).status, 'disabled')
  assert.equal(f.posts.length, 1)
})
