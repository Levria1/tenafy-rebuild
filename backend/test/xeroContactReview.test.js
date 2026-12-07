const test = require('node:test');
const assert = require('node:assert/strict');
const {review} = require('../src/services/xeroContactReview');

const org = '101';
const tenant = '12345678901234567890';
const xeroOrg = '12345678-abcd-4123-a123-123456789abc';
const contactId = '12345679-abcd-4123-a123-123456789abc';
const name = 'Test Tenant';
const number = `TENAFY-${org}-${tenant}`;
const contact = {ContactID:contactId,Name:name,ContactStatus:'ACTIVE'};
const body = {
  expected_org_id:org,ui_org_slug:'test-org',candidate:{kind:'invoice',id:'124'},
  statement:{direction:'received'},
};

function fixture({listed=[],path='create_details',basis='lease_deposit_reference',createError,recover=false}={}) {
  const calls=[];
  const pool={execute:async (sql,params)=>{
    if(sql.includes('FROM xero_browser_binding')){
      assert.deepEqual(params,[org,'test-org']);
      return [[{xero_tenant_id:xeroOrg}]];
    }
    assert.match(sql,/JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id/);
    assert.deepEqual(params,['124',org]);
    return [[{id:tenant,first_name:'Test',last_name:'Tenant'}]];
  }};
  const options={
    prepare:async (_pool,orgId,input)=>{
      assert.equal(orgId,org);
      assert.deepEqual(input.candidate,body.candidate);
      return {path,candidate:{id:'124',kind:'invoice',tenant_name:name,match_basis:basis}};
    },
    getRemote:async (_pool,orgId,endpoint,params,settings)=>{
      assert.equal(orgId,org);
      assert.equal(endpoint,'/Contacts');
      assert.equal(settings.expectedTenantId,xeroOrg);
      assert.equal(params.includeArchived,true);
      return {Contacts:params.where ? listed.filter(row=>row.ContactNumber===number) : listed};
    },
    create:async (_pool,orgId,tenantId,data,key)=>{
      assert.equal(orgId,org);
      assert.equal(tenantId,xeroOrg);
      assert.deepEqual(data,{Name:name,ContactNumber:number});
      assert.match(key,/^[a-f\d]{64}$/);
      calls.push(key);
      if(!createError||recover)listed.push({...contact,ContactNumber:number});
      if(createError)throw createError;
      return {Contacts:listed};
    },
  };
  return {calls,run:input=>review(pool,org,{...body,...input},options)};
}

test('preview is read-only, explicit approval creates the stable contact, and retry reuses it',async()=>{
  const {run,calls}=fixture();
  assert.deepEqual(await run(),{status:'confirmation_required',name,contact:null});
  assert.equal(calls.length,0);
  await assert.rejects(run({confirmed_name:'Other Tenant',expected_contact_id:null}),/name changed/);
  assert.equal(calls.length,0);
  const approval={confirmed_name:name,expected_contact_id:null};
  assert.deepEqual(await run(approval),{status:'created',contact:{id:contactId,name}});
  assert.equal((await run(approval)).status,'existing');
  assert.equal(calls.length,1);
});

test('a matching contact requires approval of the displayed ID and is reused without a write',async()=>{
  const {run,calls}=fixture({listed:[contact]});
  assert.equal((await run()).contact.id,contactId);
  await assert.rejects(run({confirmed_name:name,expected_contact_id:null}),/matching contact changed/);
  assert.equal((await run({confirmed_name:name,expected_contact_id:contactId})).status,'existing');
  assert.equal(calls.length,0);
});

test('archived contacts, duplicate matches, amount-only leads, and existing transactions create no contacts',async()=>{
  for(const [options,message] of [
    [{listed:[{...contact,ContactStatus:'ARCHIVED'}]},/duplicate or inactive/],
    [{listed:[contact,{...contact,ContactID:xeroOrg}]},/duplicate or inactive/],
    [{basis:'amount_only'},/manual contact selection/],
    [{path:'find_and_match'},/manual contact selection/],
  ]){
    const {run,calls}=fixture(options);
    await assert.rejects(run({confirmed_name:name,expected_contact_id:null}),message);
    assert.equal(calls.length,0);
  }
});

test('lost response recovers by external code and an OAuth denial reports reconnect',async()=>{
  const approval={confirmed_name:name,expected_contact_id:null};
  const recovered=fixture({createError:new Error('timeout'),recover:true});
  assert.equal((await recovered.run(approval)).contact.id,contactId);
  assert.equal(recovered.calls.length,1);
  const denied=fixture({createError:{response:{status:403}}});
  await assert.rejects(denied.run(approval),/administrator must reconnect/);
});

test('the Xero client requires the contact grant and sends a create-only request to the bound tenancy',async t=>{
  const axios=require('axios');
  const client=require('../src/services/xeroClient');
  const previousKey=process.env.XERO_TOKEN_ENCRYPTION_KEY;
  process.env.XERO_TOKEN_ENCRYPTION_KEY=Buffer.alloc(32,1).toString('hex');
  t.after(()=>{
    if(previousKey===undefined)delete process.env.XERO_TOKEN_ENCRYPTION_KEY;
    else process.env.XERO_TOKEN_ENCRYPTION_KEY=previousKey;
  });
  const connection={expires_at:new Date(Date.now()+60000),access_token_enc:client._encrypt('synthetic-token'),
    xero_tenant_id:xeroOrg,scopes:'accounting.contacts.read'};
  const pool={execute:async ()=>[[connection]]};
  const put=t.mock.method(axios,'put',async (_url,_body,_options)=>({data:{Contacts:[contact]}}));
  const request={Name:name,ContactNumber:number};
  await assert.rejects(client.createContact(pool,org,xeroOrg,request,'test-key'),/grant contact access/);
  connection.scopes='accounting.contacts';
  await assert.rejects(client.createContact(pool,org,contactId,request,'test-key'),/organisation changed/);
  assert.equal(put.mock.callCount(),0);
  await client.createContact(pool,org,xeroOrg,request,'test-key');
  const [url,payload,{headers}]=put.mock.calls[0].arguments;
  assert.equal(url,'https://api.xero.com/api.xro/2.0/Contacts');
  assert.deepEqual(payload,{Contacts:[request]});
  assert.equal(headers['Xero-Tenant-Id'],xeroOrg);
  assert.equal(headers['Idempotency-Key'],'test-key');
});
