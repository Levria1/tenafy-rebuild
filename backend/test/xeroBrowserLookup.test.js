const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const service = require('../src/services/xeroBrowserLookup');
const registry = require('../src/config/poolRegistry');
const ACCOUNT = '12345678-abcd-1234-abcd-123456789abc';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const input = () => ({ ui_org_slug: 'verified-org', xero_account_id: ACCOUNT,
  statement: { id_suffix: '1'.repeat(32), date: '2026-11-19', direction: 'received', currency: 'HKD', amount_minor: 1380000 } });

test('statement identity requires an exact date, currency, safe minor amount and strict UUID shape', () => {
  assert.equal(service.normalizeAccountId(ACCOUNT.toUpperCase()), ACCOUNT.replace(/-/g, ''));
  assert.equal(service.validateStatement(input().statement).amount, '13800.00');
  assert.equal(service.validateStatement({ ...input().statement, currency: 'JPY' }).amount, '1380000');
  for (const bad of [{ date: '2026-02-30' }, { date: '2026-13-01' }, { currency: '' }, { currency: 'ZZZ' },
    { currency: 'KWD' }, { amount_minor: 1.5 }, { amount_minor: '1380000' }, { amount_minor: 0 },
    { amount_minor: Number.MAX_SAFE_INTEGER + 1 }, { direction: 'in' }, { id_suffix: 'sl' + '1'.repeat(32) }, { reference: {} }]) {
    assert.throws(() => service.validateStatement({ ...input().statement, ...bad }), e => e.status === 400);
  }
  assert.throws(() => service.normalizeAccountId('1234-5678abcd1234abcd123456789abc'));
  assert.equal(service.decimalMinor('13800.00', 2), 1380000);
  assert.equal(service.decimalMinor('13800.001', 2), null);
});

test('mapping mismatches refuse lookup before financial or message queries', async () => {
  for (const mode of ['slug', 'reconnected', 'duplicate-bank', 'wrong-currency', 'missing-currency', 'duplicate-currency', 'rate-table-unbound']) {
    const calls = [];
    const pool = { execute: async (sql) => {
      calls.push(sql);
      if (sql.includes('FROM xero_browser_binding')) return [[{ ui_org_slug: mode === 'slug' ? 'other' : 'verified-org',
        xero_tenant_id: TENANT, connected_tenant_id: mode === 'reconnected' ? 'other' : TENANT }]];
      if (sql.includes('FROM xero_account_map')) return [[...Array(mode === 'duplicate-bank' ? 2 : 1)].map(() => ({ bank_account_id: '10', tenafy_account_setting_id: '20', currency: mode === 'wrong-currency' ? 'USD' : 'HKD' }))];
      if (sql.includes('FROM currency')) return [[...Array(mode === 'missing-currency' ? 0 : mode === 'duplicate-currency' ? 2 : 1)].map((_, i) => ({ id: String(i), detail: mode === 'rate-table-unbound' ? { HKD: 7.8, USD: 1 } : { code: 'HKD' } }))];
      throw Error('Financial query should not run');
    } };
    await assert.rejects(service.lookup(pool, '1', input()), e => e.status === 409);
    assert.ok(calls.every(sql => !/FROM (invoice|leasing|accounting|chat_message)\b/.test(sql)));
  }
});

test('HTTP lookup enforces staff authentication/permission and never trusts a request organisation', async t => {
  const calls = [];
  const pool = { execute: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('COUNT(*) AS messages')) return [[{ messages: 0, earliest: null, latest: null }]];
    if (sql.includes('password_changed_at')) return [[{ changed: null }]];
    if (sql.includes('FROM role_permission')) return [[]];
    if (sql.includes('FROM xero_browser_binding')) return params[0] === '1' ? [[{ ui_org_slug: 'verified-org', xero_tenant_id: TENANT, connected_tenant_id: TENANT }]] : [[]];
    if (sql.includes('FROM xero_account_map')) return [[{ bank_account_id: '10', tenafy_account_setting_id: '20', currency: 'HKD' }]];
    if (sql.includes('FROM currency')) return [[{ id: '30', detail: { code: 'HKD' } }]];
    if (sql.includes('FROM invoice i')) return [[{ id: '100', invoice_code: 'TEST-INV', amount: '13800', outstanding: '13800', first_name: 'Sample', last_name: 'Tenant', days_from_date: 0 }]];
    return [[]];
  } };
  let resolvedPools = 0;
  t.mock.method(require('../src/services/xeroBankCatalog'), 'getCatalog', async (_pool,org)=>({org_id:String(org),ui_org_slug:'verified-org',accounts:[],unavailable:[],read_only:true}));
  t.mock.method(registry, 'getMasterPool', () => ({ execute: async () => [[]] }));
  t.mock.method(registry, 'getOrgPool', async () => { resolvedPools++; return pool; });
  // auth destructures the pool resolver on first load.
  delete require.cache[require.resolve('../src/middleware/auth')];
  delete require.cache[require.resolve('../src/routes/xeroBrowser')];
  const app = express(); app.use(express.json()); app.use('/browser', require('../src/routes/xeroBrowser'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = async (claims, body = input(), path = '/lookup', method = 'POST') => {
    const token = claims ? jwt.sign({ id: '99', orgId: '1', ...claims }, config.jwtSecret, { expiresIn: '1m' }) : '';
    return fetch(`http://127.0.0.1:${server.address().port}/browser${path}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, ...(method !== 'GET' ? { body: JSON.stringify(body) } : {}) });
  };
  assert.equal((await request(null)).status, 401);
  assert.equal((await request(null,null,'/accounts','GET')).status,401);
  assert.equal((await request({permissions:[]},null,'/accounts','GET')).status,403);
  assert.equal((await request(null, input(), '/history')).status, 401);
  assert.equal((await request({ permissions: [] }, input(), '/history')).status, 403);
  assert.equal((await request({ permissions: ['*'] }, {...input(), cursor: 'forged'}, '/history')).status, 400);
  assert.equal((await request({ permissions: ['*'] }, {...input(),lookback_days:365}, '/history')).status,400);
  const history = await request({ permissions: ['*'] }, {...input(), allowUnlinked:true, org_id:'2'}, '/history');
  assert.equal(history.status, 200);
  const historyData=(await history.json()).data;
  assert.equal(historyData.evidence.search_scope, 'retained_tenafy_history');
  assert.equal(historyData.evidence.unlinked_included,false,'Payload cannot enable unlinked access');
  assert.equal(historyData.identity.org_id,'1');
  const all=await request({ permissions: ['*'] },{...input(),lookback_days:'all'},'/history');
  assert.equal(all.status,200);assert.equal((await all.json()).data.evidence.lookback_days,'all');
  assert.equal((await request({ permissions: [] })).status, 403);
  assert.equal((await request({ role: 'tenant', permissions: ['*'] })).status, 401);
  assert.equal((await request({ isMasterAdmin: true, permissions: ['*'] })).status, 403);
  assert.equal((await request({ orgId: '2', permissions: ['*'] }, { ...input(), org_id: '1' })).status, 409);
  assert.equal((await request({ permissions: ['*'] }, { ...input(), expected_org_id: '2' })).status, 409);
  const binding = await request({ permissions: ['*'] }, null, '/binding', 'GET');
  assert.equal((await binding.json()).data.org_id, '1');
  assert.equal((await request({ permissions: ['LANDLORD/ACCOUNTING_CREATE'] }, { ui_org_slug: 'verified-org' }, '/binding', 'PUT')).status, 403);
  assert.equal((await request({ permissions: ['LANDLORD/ACCOUNTING_CREATE'] }, { currency_id: '30', currency_code: 'HKD', confirm_invoice_lease_currency: true }, '/currency', 'PUT')).status, 403);
  const response = await request({ permissions: ['LANDLORD/ACCOUNTING_CREATE'] }, { ...input(), org_id: '2', bank_account_id: '999' });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const { data } = await response.json();
  assert.equal(data.identity.org_id, '1'); assert.equal(data.identity.bank_account_id, '10');
  assert.equal(data.candidates[0].id, '100'); assert.equal(data.candidates[0].outstanding_minor, 1380000);
  assert.deepEqual(data.capabilities, { read_only: true, live_autofill: false, final_confirmation: 'staff' });
  // The staff Chrome helper only reads. A viewer must be able to connect,
  // look up and page history without being granted payment-writing permission.
  const viewer = { permissions: ['LANDLORD/ACCOUNTING_LIST'] };
  for (const [path, method, body] of [['/binding','GET',null],['/accounts','GET',null],['/lookup','POST',input()],['/history','POST',{...input(),lookback_days:'all'}]]) {
    const read = await request(viewer, body, path, method);
    assert.equal(read.status, 200, `Accounting viewer can use ${path}`);
    assert.equal(read.headers.get('cache-control'), 'no-store');
    const data = (await read.json()).data;
    assert.equal(data.org_id || data.identity.org_id, '1');
    if (!['/binding','/accounts'].includes(path)) assert.deepEqual(data.capabilities, {read_only:true,live_autofill:false,final_confirmation:'staff'});
  }
  assert.equal((await request(viewer, {ui_org_slug:'verified-org',xero_tenant_id:TENANT},'/binding','PUT')).status,403);
  assert.equal((await request(viewer, {currency_id:'30',currency_code:'HKD',confirm_invoice_lease_currency:true},'/currency','PUT')).status,403);
  const slipId = '72fd5b08-9357-4ef3-800e-91320f8bddec';
  assert.equal((await request(null,null,`/slips/${slipId}/original`,'GET')).status,401);
  for (const path of ['/slips','/slips/switchboard/list','/slips/switchboard/import',
    `/slips/${slipId}/verify`,`/slips/${slipId}/approve`]) {
    assert.equal((await request(viewer,{},path)).status,403);
  }
  assert.equal((await request({permissions:['LANDLORD/INVOICE_LIST']})).status,403,'Unrelated view permission does not grant access');
  assert.ok(calls.every(c => /^\s*SELECT\b/.test(c.sql)));
  let commits = 0, rollbacks = 0;
  const currencyBindings = [];
  pool.getConnection = async () => ({
    beginTransaction: async () => {}, commit: async () => { commits++; }, rollback: async () => { rollbacks++; }, release() {},
    execute: async (sql, params) => { calls.push({ sql, params });
      if (sql.includes('FROM xero_connection')) return [[{ xero_tenant_id: TENANT }]];
      if (sql.includes('FROM currency WHERE')) return [[{ id: '30', detail: { HKD: 7.8, USD: 1 } }]];
      if (sql.includes('FROM xero_browser_currency_binding')) return [currencyBindings];
      if (sql.includes('INSERT INTO xero_browser_currency_binding')) currencyBindings.push({ currency_id: params[1], currency_code: params[2] });
      return [[]]; },
  });
  const adminClaims = { permissions: ['*'], isSuperAdmin: true };
  const wrong = await request(adminClaims, { ui_org_slug: 'verified-org', xero_tenant_id: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee' }, '/binding', 'PUT');
  assert.equal(wrong.status, 409); assert.equal(rollbacks, 1); assert.equal(commits, 0);
  const bound = await request(adminClaims, { ui_org_slug: 'verified-org', xero_tenant_id: TENANT.toUpperCase() }, '/binding', 'PUT');
  assert.equal(bound.status, 200); assert.equal(commits, 1);
  assert.equal(calls.filter(c => /^\s*INSERT INTO xero_browser_binding/.test(c.sql)).length, 1);
  assert.equal((await request(adminClaims, { currency_id: '30', currency_code: 'HKD' }, '/currency', 'PUT')).status, 400);
  assert.equal((await request(adminClaims, { currency_id: '30', currency_code: 'HKD', confirm_invoice_lease_currency: true }, '/currency', 'PUT')).status, 200);
  assert.equal((await request(adminClaims, { currency_id: '30', currency_code: 'USD', confirm_invoice_lease_currency: true }, '/currency', 'PUT')).status, 409);
  assert.equal(calls.filter(c => /^\s*INSERT INTO xero_browser_currency_binding/.test(c.sql)).length, 1);
  assert.ok(calls.every(c => !/^\s*UPDATE currency\b/i.test(c.sql)), 'Legacy rate-table JSON must remain untouched');
  const beforeBurst = resolvedPools;
  let blockedBeforeAuth = false;
  for (let i = 0; i < 121; i++) {
    const burst = await request({ id: String(10000 + i), permissions: ['*'] }, {});
    if (burst.status === 429) {
      const body = await burst.json();
      if (body.message === 'Too many requests. Please wait before retrying.') blockedBeforeAuth = true;
    } else assert.equal(burst.status, 400);
  }
  assert.equal(blockedBeforeAuth, true);
  assert.ok(resolvedPools - beforeBurst < 121, 'IP limiter must stop the burst before auth resolves an org pool');
});

test('all-property incoming scope still requires identifying evidence and suppresses duplicate unit leads', async () => {
  const mapping = {all_properties_incoming:true,bank_account_id:'10',currency_id:'30',account_setting_id:'20'};
  const run = async (statement, rows = []) => {
    const inputRow = service.validateStatement({...input().statement,...statement});
    const calls = [];
    const pool = { execute: async (sql,params) => { calls.push({sql,params}); return [rows]; } };
    const invoices = await service.sourcesFor(mapping,inputRow).fetchInvoices(pool,'1',inputRow);
    return {calls,invoices};
  };
  const sample = {id:'100',invoice_code:'TRIV35721',amount:'13800',outstanding:'13800'};
  assert.equal((await run({}, [sample])).calls.length,0,'Wise never uses an amount alone');
  const named = await run({payee:'Sample Tenant'},[sample]);
  assert.equal(named.invoices.length,1);
  assert.match(named.calls[0].sql,/p\.deleted_at IS NULL AND 1=1/);
  assert.ok(named.calls[0].params.includes('1') && named.calls[0].params.includes('30'));
  const spent = await run({direction:'spent',payee:'Sample Tenant'},[sample]);
  assert.match(spent.calls[0].sql,/AND p\.bank_account_id=\?/);
  const note = {identity_incomplete:true, description:'December rent - Mercer 5B'};
  const unit = await run(note,[sample]);
  assert.equal(unit.invoices[0]._property_unit,true);
  assert.match(unit.calls[0].sql,/HAVING outstanding=\?.*LIMIT 2/);
  assert.deepEqual(unit.calls[0].params.slice(-3),['Mercer','5B','13800.00']);
  assert.deepEqual((await run(note,[sample,{...sample,id:'101'}])).invoices,[]);
});

test('Wise split first name fallback uses only a confirmed rent reference and a unique exact unit and balance', async () => {
  const mapping = {all_properties_incoming:true,bank_account_id:'10',currency_id:'30',account_setting_id:'20'};
  const accountNote = 'December rent - Mercer 5B';
  const body = {payee:'Sample Tenant',reference:accountNote,description:'Received money from Sample Tenant with reference '+accountNote};
  const invoice = {id:'100',invoice_code:'TRIV35721',amount:'13800',outstanding:'13800',first_name:'Sample Middle',last_name:'Tenant'};
  const execute = async (change={},fallback=[invoice],map=mapping) => {
    const statement=service.validateStatement({...input().statement,...body,...change});
    const calls=[];
    const pool={execute:async (sql,params)=>{calls.push({sql,params});return [calls.length===2?fallback:[]];}};
    return {rows:await service.sourcesFor(map,statement).fetchInvoices(pool,'1',statement),calls};
  };
  const one=await execute();
  assert.equal(one.rows[0]._wise_short_name,true);
  assert.ok(one.calls[0].params.includes('Mercer'),'The exact-name query must still use the stated unit.');
  assert.deepEqual(one.calls[1].params.slice(-5),['Mercer','5B','Sample','Tenant','13800.00']);
  assert.match(one.calls[1].sql,/HAVING outstanding=\?/);
  assert.deepEqual((await execute({},[invoice,{...invoice,id:'101'}])).rows,[]);
  assert.equal((await execute({description:'Received money from Other Payer with reference '+accountNote})).calls.length,1);
  assert.equal((await execute({reference:'Rent - Another 5B'})).calls.length,1);
  assert.equal((await execute({},[invoice],{...mapping,all_properties_incoming:false})).calls.length,1);
});

test('a processor memo can match one deposit invoice by exact lease, unit and balance within the mapped bank', async () => {
  const mapping={bank_account_id:null,currency_id:'30',account_setting_id:'20'};
  const prefix='/ORDP/Wise Payments Hong Kong Limited/BREF/tracking/REMI/';
  const invoice={id:'100',invoice_code:'TRIV12345',amount:'13800',outstanding:'13800'};
  const run=async (memo,overrides={},results=[invoice])=>{
    const statement=service.validateStatement({...input().statement,description:prefix+memo,...overrides});
    const calls=[];
    const pool={execute:async (sql,params)=>{calls.push({sql,params});return [calls.length===2?results:[]];}};
    return {rows:await service.sourcesFor(mapping,statement).fetchInvoices(pool,'1',statement),calls};
  };
  const matched=await run('Deposit Flat 4A LEA1234');
  assert.equal(matched.rows[0]._lease_deposit_reference,true);
  assert.match(matched.calls[1].sql,/bank_history\.account_setting_id=\?/);
  assert.match(matched.calls[1].sql,/l\.id=i\.leasing_id.*[\s\S]*REGEXP_LIKE\(l\.lease_no/);
  assert.match(matched.calls[1].sql,/HAVING outstanding=\?.*LIMIT 2/);
  assert.deepEqual(matched.calls[1].params.slice(-5,-2),['4A','4A','4A']);
  assert.equal((await run('Deposit LEA1234')).calls.length,1);
  assert.equal((await run('Rent Flat 4A LEA1234')).calls.length,1);
  assert.equal((await run('Deposit Flat 4A LEA1234',{reference:'TRIV12345'})).calls.length,1);
  assert.equal((await run('Deposit Flat 4A LEA1234',{payee:'Other Person'})).calls.length,1);
  assert.deepEqual((await run('Deposit Flat 4A LEA1234',{},[invoice,{...invoice,id:'101'}])).rows,[]);
});

test('an explicit wider search only follows a complete empty incoming search and requires strong invoice evidence', async () => {
  const exact={id:'100',invoice_code:'TRIV12345',amount:'13800',outstanding:'13800',first_name:'Sample',last_name:'Tenant'};
  const run=async ({fallback=false, bankRows=[], balance='13800', statement={}, failBank=false, outsideRows}={})=>{
    let wideQueries=0;
    const pool={execute:async (sql,params)=>{
      if(sql.includes('FROM xero_browser_binding')) return [[{ui_org_slug:'verified-org',xero_tenant_id:TENANT,connected_tenant_id:TENANT}]];
      if(sql.includes('FROM xero_account_map')) return [[{bank_account_id:'10',tenafy_account_setting_id:'20',currency:'HKD'}]];
      if(sql.includes('FROM currency')) return [[{id:'30',detail:{code:'HKD'}}]];
      if(sql.includes('FROM invoice i')){
        assert.ok(params.includes('1') && params.includes('30'));
        if(sql.includes('p.deleted_at IS NULL AND 1=1')){
          wideQueries++;
          return [outsideRows ?? [{...exact,outstanding:balance},{...exact,id:'101',first_name:'Other'}]];
        }
        if(failBank)throw Error('Invoice database unavailable');
        return [bankRows];
      }
      return [[]];
    }};
    const body=input();
    body.statement={...body.statement,payee:'Sample Tenant',...statement};
    body.all_properties_fallback=fallback;
    const data=await service.lookup(pool,'1',body);
    return {data,wideQueries};
  };
  const normal=await run();
  assert.equal(normal.data.all_properties_available,true);
  assert.equal(normal.wideQueries,0);
  const wide=await run({fallback:true});
  assert.equal(wide.wideQueries,1);
  assert.equal(wide.data.all_properties_searched,true);
  assert.deepEqual(wide.data.candidates.map(row=>[row.id,row.match_basis]),[['100','outside_bank_scope']]);
  assert.deepEqual((await run({fallback:true,balance:'13799'})).data.candidates,[]);
  const payer={payee:'Sample Junior Tenant Smith'};
  const partial={...exact,first_name:'Samuel Junior Tenant',last_name:'Smith'};
  const outside=await run({fallback:true,statement:payer,outsideRows:[partial]});
  assert.deepEqual(outside.data.candidates.map(row=>[row.id,row.match_basis]),[['100','partial_name']]);
  const duplicate=await run({fallback:true,statement:payer,outsideRows:[partial,{...partial,id:'102'}]});
  assert.deepEqual(duplicate.data.candidates,[]);
  const complete={...exact,id:'103',first_name:'Sample Junior Tenant',last_name:'Smith'};
  const preferred=await run({fallback:true,statement:payer,outsideRows:[partial,complete]});
  assert.deepEqual(preferred.data.candidates.map(row=>[row.id,row.match_basis]),[['103','outside_bank_scope']]);
  for(const refused of [
    {bankRows:[exact]}, {failBank:true}, {statement:{direction:'spent'}}, {statement:{payee:''}},
  ]){
    assert.equal((await run({fallback:true,...refused})).wideQueries,0);
  }
});
