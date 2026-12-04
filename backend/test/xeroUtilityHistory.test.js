const test = require('node:test');
const assert = require('node:assert/strict');
const history = require('../src/services/xeroUtilityHistory');
const browser = require('../src/services/xeroBrowserLookup');
const { prepare } = require('../src/services/xeroFillReview');

const id = n => `${String(n).padStart(8,'0')}-abcd-abcd-abcd-123456789abc`;
const account = 'a'.repeat(32);
const number = '1012345678';
const clpNumber = '21012345678';
const statement = {
  id_suffix: 'b'.repeat(32), date: '2026-12-03', direction: 'spent', currency: 'HKD',
  amount_minor: 75400, description: `/EREF/${number}/PURP/OT`,
};
const body = { expected_org_id:'1', ui_org_slug:'verified-org', xero_account_id:account, statement };
const row = (key, date, options = {}) => {
  const accountNumber = options.number || number;
  const contact = options.contact || 'Test Property H K ELECTRIC';
  return { id:String(key), payment_date:date, reference:accountNumber, contact_name:contact,
    raw_payload: { Type:'SPEND', Status:'AUTHORISED', Total:987,
      Contact:{ ContactID:id(1), Name:contact },
      LineItems:[{ Description:accountNumber, AccountCode:'UTIL', TaxType:'NONE',
        Tracking:[{Name:'Property',Option:options.property || 'Test Property'}] }],
    } };
};
const prior = [row(2,'2026-11-03'),row(1,'2026-10-03')];
function poolWith(rows) {
  return { execute: async (sql,args) => {
    if(sql.includes('FROM xero_browser_binding'))return [[{ui_org_slug:'verified-org',xero_tenant_id:'tenant',connected_tenant_id:'tenant'}]];
    if(sql.includes('FROM xero_account_map'))return [[{bank_account_id:'1',tenafy_account_setting_id:'2',currency:'HKD'}]];
    if(sql.includes('FROM currency'))return [[{id:'3',detail:{code:'HKD'}}]];
    assert.match(sql,/xero_pending_reconciliation/);
    assert.match(sql,/org_id=\? AND xero_account_id IN \(\?,\?\)/);
    assert.match(sql,/amount<0/);
    assert.doesNotMatch(sql,/amount\s*=\s*\?/);
    assert.equal(args[0],'1');
    assert.equal(args[1],account);
    assert.equal(args[4],statement.date);
    return [rows];
  } };
}

test('HK Electric uses the exact recurring number and earlier coding without an invoice or past amount match', async()=>{
  const result=await browser.lookup(poolWith(prior),'1',body);
  assert.equal(result.utility_history,'match');
  assert.equal(result.identity.statement.amount_minor,75400);
  const [candidate]=result.candidates;
  assert.equal(candidate.kind,'utility');
  assert.equal(candidate.code,'HK Electric');
  assert.equal(candidate.history_count,2);
  assert.equal(candidate.property_name,'Test Property');
});

test('CLP recognition, mismatched number and conflicting property stay scoped', async()=>{
  const clp={...statement,payee:'CLP POWER',description:`Account ${clpNumber}`};
  const result=await browser.lookup(poolWith([row(3,'2026-11-03',{number:clpNumber,contact:'CLP POWER'})]),'1',{...body,statement:clp});
  assert.equal(result.candidates[0].code,'CLP');
  assert.equal(result.candidates[0].history_count,1);
  const explicit={...body,statement:{...statement,payee:'HK ELECTRIC'}};
  const conflict=await browser.lookup(poolWith([prior[0],row(1,'2026-10-03',{property:'Different Property'})]),'1',explicit);
  assert.equal(conflict.utility_history,'conflict');
  assert.deepEqual(conflict.candidates,[]);
  const embedded=await browser.lookup(poolWith([row(3,'2026-11-03',{number:number+'1'})]),'1',explicit);
  assert.equal(embedded.utility_history,'no_history');
  assert.deepEqual(embedded.candidates,[]);
  assert.equal(history.statementHint({...statement,direction:'received'}),null);
  assert.equal(history.statementHint({...statement,currency:'USD'}),null);
  assert.equal(history.statementHint({...statement,description:'Unrelated '+number}),null);
});

test('utility preparation verifies current Xero coding and stops on existing expenses without querying invoices', async()=>{
  const catalog = {
    '/Accounts': {Accounts:[{AccountID:id(2),Status:'ACTIVE',Type:'EXPENSE',Code:'UTIL',Name:'Utilities'}]},
    '/TaxRates': {TaxRates:[{Status:'ACTIVE',TaxType:'NONE',Name:'No tax',EffectiveRate:0}]},
    '/TrackingCategories': {TrackingCategories:[{TrackingCategoryID:id(3),Status:'ACTIVE',Name:'Property',
      Options:[{TrackingOptionID:id(4),Status:'ACTIVE',Name:'Test Property'}]}]},
    '/Contacts': {Contacts:[{ContactID:id(1),ContactStatus:'ACTIVE',Name:'Test Property H K ELECTRIC'}]},
  };
  let entries=[];
  const getRemote=async(_pool,_org,path,params)=>{
    if(path==='/BankTransactions'){
      assert.match(params.where,/Date == DateTime\(2026,12,3\)/);
      return {BankTransactions:entries};
    }
    assert.ok(catalog[path],path);
    return catalog[path];
  };
  const run=()=>prepare(poolWith(prior),'1',{...body,candidate:{kind:'utility',id:'2'}},{getRemote});
  const draft=await run();
  assert.equal(draft.fields.amount_minor,75400);
  assert.equal(draft.fields.reference,'UTIL-'+statement.id_suffix);
  assert.match(draft.fields.description,/Test Property · HK Electric/);
  assert.deepEqual(draft.defaults,{contact_id:id(1),account_id:id(2),tax_id:'NONE',tracking:{[id(3)]:id(4)}});
  assert.equal(draft.identity_verified,true);
  assert.equal(draft.financial_writes,false);
  entries=[{Type:'SPEND',Total:754,Reference:'Current bill',BankAccount:{AccountID:account},Contact:{ContactID:id(1)}}];
  assert.equal((await run()).path,'find_and_match');
  entries.push({...entries[0],Reference:'Another bill'});
  await assert.rejects(run(),/manual Find & Match review/);
  entries=[];
  catalog['/Accounts'].Accounts=[];
  await assert.rejects(run(),/no longer matches active Xero settings/);
});
