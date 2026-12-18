import {readFileSync, existsSync} from 'node:fs';
const config=JSON.parse(readFileSync('config.json'));
const wit=readFileSync('wasm/lnbits-extension.wit','utf8');
for(const e of config.wasm.exports) if(!wit.includes(`export ${e.name}:`)) throw new Error(`Missing WIT export ${e.name}`);
for(const route of config.ui_routes) if(!existsSync(route.entrypoint)) throw new Error('Missing UI');
if(config.permissions.some(p=>p.id.startsWith('wallet.pay'))) throw new Error('Receive-only clone must not request spending');
for (const name of ['create-payment', 'payment-status', 'recover-payment', 'retry-webhook',
                    'update-source', 'delete-source', 'handle-invoice-paid', 'delete-record']) {
  if (!config.wasm.exports.some(e => e.name === name && e.sync)) throw new Error('Missing owner lock: '+name);
}
for (const name of ['recover-payment', 'list-unsettled', 'retry-webhook', 'delete-record']) {
  const routes = config.api_routes.filter(r => r.export === name);
  if (!routes.length || routes.some(r => r.auth !== 'user')) throw new Error('Expected private route: '+name);
}
for (const name of ['create-payment', 'payment-status']) {
  if (!config.api_routes.some(r => r.export === name && r.ownerContext)) throw new Error('Missing owner context: '+name);
}
console.log('Manifest, WIT, UI and receive-only permissions: OK');
