const test = require('node:test');
const assert = require('node:assert/strict');
const { discover } = require('../src/services/xeroReceiptDiscovery');

const statement = {date:'2026-11-27',currency:'HKD',amount_minor:1500000,reference:'BANK123456'};
const file = {buffer:Buffer.from('89504e470d0a1a0a','hex'),mimetype:'image/png'};
const item = (id,email,extra={}) => ({message_id:id,attachment_id:id,channel:'email',sender_email:email,received_at:'2026-11-28T12:00:00Z',...extra});

test('receipt discovery follows pagination and reads only attachments from the matched contact', async () => {
  const scanned = [];
  const downloads = [];
  const result = await discover(null,'1',statement,[],{
    contactsFor:async()=>[{email:'payer@example.test',threads:[]}],
    list:async(_org,params)=>{
      if (params.senderEmail) throw Object.assign(Error('old API'),{status:400});
      scanned.push(params.cursor);
      return params.cursor ? {items:[item('receipt',' PAYER@example.test '),item('wrong-date','payer@example.test',{received_at:'2026-11-08T12:00:00Z'})]}
        : {items:[item('unrelated','somebody@example.test')],next_cursor:'second',truncated:true};
    },
    download:async(_org,id)=>{ downloads.push(id); return {file}; },
    ocr:{extractText:async()=> 'Amount paid: HKD 15,000.00\nTransfer date: 2026-11-27\nReference: BANK123456'},
  });
  assert.deepEqual(scanned,[undefined,'second']);
  assert.deepEqual(downloads,['receipt']);
  assert.equal(result.status,'limited');
  assert.equal(result.items[0].reference_match,true);
  assert.equal(result.items[0].amount_minor,1500000);
  assert.equal(Object.hasOwn(result.items[0],'sender_email'),false);
});

test('receipt discovery starts with linked threads, rejects another email sender and preserves OCR failures', async () => {
  const calls = [];
  const downloads = [];
  const contact = {email:'payer@example.test',phone:'+852 6543 2100',threads:['linked']};
  const result = await discover(null,'2',statement,[],{
    contactsFor:async()=>[contact],
    list:async(_org,params)=>{
      calls.push(params.conversationId || params.senderEmail || params.senderPhone);
      if (params.senderEmail) return {items:[]};
      if (params.senderPhone) return {items:[item('known-phone',null,{channel:'whatsapp',sender_phone:'65432100'})]};
      return {items:[item('wrong-payer','else@example.test',{conversation_id:'linked'}),item('bad-scan',contact.email)]};
    },
    download:async(_org,id)=>{ downloads.push(id); if(id==='bad-scan') throw Error('missing file'); return {file}; },
    ocr:{extractText:async()=> 'Amount paid: HKD 18,000.00\nTransfer date: 2026-11-27'},
  });
  assert.deepEqual(calls,['linked','payer@example.test','85265432100']);
  assert.deepEqual(downloads,['bad-scan','known-phone']);
  assert.deepEqual(result,{status:'limited',items:[]});
  assert.deepEqual(await discover(null,'2',statement,[],{contactsFor:async()=>[]}),{status:'no_contact',items:[]});
});

test('a sender-scoped Wise receipt with an exact amount can be reviewed when OCR leaves the date blank', async () => {
  const result = await discover(null,'wise-fixture',statement,[],{
    contactsFor:async()=>[{email:'payer@example.test',threads:[]}],
    list:async()=>({items:[item('wise-file','payer@example.test')]}),
    download:async()=>({file}),
    ocr:{extractText:async()=> '15,000 HKD\nYou sent 15,000 HKD to Test Recipient.'},
  });
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].transfer_date,null);
  assert.equal(result.items[0].amount_minor,1500000);
});

test('a completed bank-transfer photo verifies by its embedded remittance reference', async () => {
  const result = await discover(null,'bank-photo-fixture',{
    ...statement,amount_minor:2100,reference:'',description:'/ORDP/TEST PAYER/EREF/BANK987654/REMI/Stamp fee',
  },[],{
    contactsFor:async()=>[{phone:'85265432100',threads:[]}],
    list:async()=>({items:[item('bank-photo',null,{channel:'whatsapp',sender_phone:'65432100'})]}),
    download:async()=>({file}),
    ocr:{extractText:async()=> 'Transfer Completed\nSuccessfully transferred HKD 21.00 to\nTest Recipient\nTransaction ID BANK987654\nTransfer date\nToday, 27 Nov 2026'},
  });
  assert.equal(result.status,'complete');
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].amount_minor,2100);
  assert.equal(result.items[0].transfer_date,'2026-11-27');
  assert.equal(result.items[0].reference_match,true);
});
