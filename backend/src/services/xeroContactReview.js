const {createHash} = require('crypto');
const fillReview = require('./xeroFillReview');
const xero = require('./xeroClient');
const {personOrCompanyName} = require('../utils/personName');
const {normal} = require('../utils/xeroStatementIdentity');

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const numericId = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const fail = (message,status=409) => { throw Object.assign(new Error(message),{status}); };

function contacts(result) {
  if (!Array.isArray(result?.Contacts)) fail('Xero could not verify its contact list. Retry shortly.',503);
  return result.Contacts;
}

function usable(contact) {
  return contact?.ContactStatus === 'ACTIVE' && uuid(contact.ContactID) && Boolean(contact.Name);
}

function publicContact(contact) {
  return {id:contact.ContactID,name:contact.Name};
}

async function review(pool, orgId, body, options={}) {
  if (!numericId(orgId) || body?.expected_org_id !== orgId || typeof body.ui_org_slug !== 'string') fail('Reconnect to the expected Tenafy organisation.');
  if (body.candidate?.kind !== 'invoice' || !numericId(body.candidate.id) || body.statement?.direction !== 'received') {
    fail('Select an incoming Tenafy invoice to review.',400);
  }
  const confirming = Object.hasOwn(body,'confirmed_name');
  if (confirming && (typeof body.confirmed_name !== 'string' ||
      !(body.expected_contact_id === null || uuid(body.expected_contact_id)))) {
    fail('Review the proposed Xero contact before confirming.',400);
  }

  const [[binding]] = await pool.execute(
    'SELECT xero_tenant_id FROM xero_browser_binding WHERE org_id=? AND ui_org_slug=?',
    [orgId,body.ui_org_slug]
  );
  if (!uuid(binding?.xero_tenant_id)) fail('The Xero organisation mapping is unavailable.');
  const tenantId = binding.xero_tenant_id;
  const getRemote = options.getRemote || xero.xeroApiGet;
  const get = (pool,orgId,path,params,settings={}) => getRemote(pool,orgId,path,params,{
    timeoutMs:6000,...settings,expectedTenantId:tenantId,
  });
  const prepared = await (options.prepare || fillReview.prepare)(pool,orgId,body,{getRemote:get});
  if (prepared.path !== 'create_details' || prepared.candidate.kind !== 'invoice' ||
      ['property_unit','amount_only'].includes(prepared.candidate.match_basis)) {
    fail('This invoice needs manual contact selection in Xero.');
  }

  const [[tenant]] = await pool.execute(
    `SELECT CAST(t.id AS CHAR) AS id,t.type,t.first_name,t.middle_name,t.last_name,t.company_name
     FROM invoice i JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id AND t.deleted_at IS NULL
     WHERE i.id=? AND i.org_id=? AND i.deleted_at IS NULL AND i.status IN (0,2) AND i.type=0`,
    [prepared.candidate.id,orgId]
  );
  const name = tenant && personOrCompanyName(tenant).replace(/\s+/g,' ').trim();
  if (!numericId(tenant?.id) || !name || [...name].length>255 || /[<>\p{Cc}]/u.test(name) ||
      name !== prepared.candidate.tenant_name?.replace(/\s+/g,' ').trim()) {
    fail('The invoice’s named tenant could not be verified. Prepare the review again.');
  }
  if (confirming && body.confirmed_name !== name) fail('The proposed contact name changed. Review it again.');

  const number = `TENAFY-${orgId}-${tenant.id}`;
  const list = async params => {
    let result;
    try {
      result=await get(pool,orgId,'/Contacts',{page:1,pageSize:100,includeArchived:true,...params});
    } catch {
      fail('Could not check Xero’s contacts. Reconnect or retry.',503);
    }
    const found=contacts(result);
    if (found.length>=100) fail('Too many possible Xero contacts. Choose the contact in Xero.');
    return found;
  };
  const byNumber=async () => (await list({where:'ContactNumber=='+JSON.stringify(number)}))
    .filter(contact=>contact.ContactNumber===number);
  const linked=await byNumber();
  const sameName=linked.length ? [] : (await list({searchTerm:name}))
    .filter(contact=>normal(contact.Name)===normal(name));
  const matches=linked.length ? linked : sameName;
  if (matches.length>1 || (matches.length===1 && !usable(matches[0]))) {
    fail('Xero has duplicate or inactive contacts for this tenant. Choose the correct contact in Xero.');
  }
  const existing=matches[0];
  if (!confirming) return {status:'confirmation_required',name,contact:existing ? publicContact(existing) : null};
  if (existing) {
    const sameSelection=existing.ContactID.toLowerCase()===body.expected_contact_id?.toLowerCase();
    const alreadyCreated=body.expected_contact_id===null && existing.ContactNumber===number && existing.Name===name;
    if (!sameSelection && !alreadyCreated) fail('Xero’s matching contact changed. Review it again.');
    return {status:'existing',contact:publicContact(existing)};
  }
  if (body.expected_contact_id!==null) fail('The selected contact is no longer available. Review it again.');

  const create=options.create || xero.createContact;
  const contact={Name:name,ContactNumber:number};
  const key=createHash('sha256').update(JSON.stringify([tenantId,contact])).digest('hex');
  let result;
  try {
    result=await create(pool,orgId,tenantId,contact,key);
  } catch (error) {
    if (error.status===409) throw error;
    if ([401,403].includes(error.response?.status)) fail('A Xero administrator must reconnect Xero and grant contact access.');
    // Xero may have accepted a request whose response was lost. Recover by
    // the exact external contact code, without sending a second write.
    const recovered=await byNumber();
    if (recovered.length===1 && usable(recovered[0]) && recovered[0].Name===name) {
      return {status:'existing',contact:publicContact(recovered[0])};
    }
    fail('Xero could not confirm contact creation. Search for the contact again before retrying.',503);
  }
  const created=contacts(result);
  if (created.length!==1 || !usable(created[0]) || created[0].ContactNumber!==number || created[0].Name!==name) {
    fail('Xero could not verify the created contact. Search for it before retrying.',503);
  }
  return {status:'created',contact:publicContact(created[0])};
}

module.exports={review};
