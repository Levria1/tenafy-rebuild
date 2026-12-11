const { orgTimeSql } = require('../utils/orgTime');

const normalize = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

function resolveSignerTenants(signers, leaseTenants) {
  const linkedIds = new Set(signers.filter(signer => signer.tenant_id != null).map(signer => String(signer.tenant_id)));
  const candidates = signers.map(signer => {
    if (signer.tenant_id != null || !normalize(signer.original_name)) return null;
    const name = normalize(signer.original_name);
    const email = normalize(signer.signer_email);
    const matches = leaseTenants.filter(tenant => {
      const tenantName = [tenant.first_name, tenant.middle_name, tenant.last_name].filter(Boolean).join(' ');
      return !linkedIds.has(String(tenant.id))
        && [tenantName, tenant.company_name].some(value => normalize(value) === name)
        && (!email || [tenant.email, tenant.secondary_email].some(value => normalize(value) === email));
    });
    return matches.length === 1 ? matches[0] : null;
  });
  return signers.map((signer, index) => {
    const candidate = candidates[index];
    const match = candidate && candidates.filter(value => value && String(value.id) === String(candidate.id)).length === 1
      ? candidate : null;
    const profile = match || signer;
    return {
      id: signer.tenant_id ?? match?.id ?? null, first_name: signer.signer_name,
      id_card: profile.id_card, id_type: profile.id_type, company_name: profile.company_name, type: profile.type,
      signed_name: signer.signer_name,
    };
  });
}

/**
 * The template text the landlord's name and BR number are read from (they exist
 * nowhere else in Tenafy — each entity's number is typed into its own templates).
 *
 * The EXACT version the document was generated from: the live row if the template
 * is still at that version, otherwise the snapshot in lease_template_revision (an
 * edit snapshots the outgoing version there). A deleted template still counts — the
 * contract was signed with it. Some versions were snapshotted twice; take the latest.
 *
 * Only when the document records no template (a paper signing) fall back to the
 * property's allowed templates, which the payload uses only if they all agree.
 */
async function loadLandlordTemplates(pool, orgId, templateId, templateVersion, propertyId) {
  const html = r => (r ? [r.header_html, r.body_html, r.footer_html].filter(Boolean).join(' ') : null);
  if (templateId != null && templateVersion != null) {
    const [[live]] = await pool.execute(
      `SELECT header_html, body_html, footer_html FROM lease_template
        WHERE id = ? AND org_id = ? AND version = ? LIMIT 1`,
      [String(templateId), orgId, Number(templateVersion)]
    );
    if (live) return { signedTemplateHtml: html(live), propertyTemplateHtmls: [] };
    const [[snap]] = await pool.execute(
      `SELECT r.header_html, r.body_html, r.footer_html
         FROM lease_template_revision r
         JOIN lease_template t ON t.id = r.template_id
        WHERE r.template_id = ? AND r.version = ? AND t.org_id = ?
        ORDER BY r.edited_at DESC, r.id DESC LIMIT 1`,
      [String(templateId), Number(templateVersion), orgId]
    );
    if (snap) return { signedTemplateHtml: html(snap), propertyTemplateHtmls: [] };
  }
  if (templateId != null || templateVersion != null) {
    return { signedTemplateHtml: null, propertyTemplateHtmls: [], missingSignedTemplate: true };
  }
  const [rows] = await pool.execute(
    `SELECT lt.header_html, lt.body_html, lt.footer_html
       FROM property_lease_template plt
       JOIN lease_template lt ON lt.id = plt.template_id
      WHERE plt.property_id = ? AND plt.org_id = ? AND lt.org_id = ? AND lt.deleted_at IS NULL`,
    [String(propertyId), orgId, orgId]
  );
  return { signedTemplateHtml: null, propertyTemplateHtmls: rows.map(html) };
}

async function loadSignedRequestContext(pool, orgId, requestId) {
  const [[row]] = await pool.execute(
    `SELECT sr.id, sr.lease_id, sr.status, sr.signature_method, f.id AS signed_file_id,
            sr.template_id, sr.template_version,
            DATE_FORMAT(sr.term_start, '%Y-%m-%d') AS term_start,
            DATE_FORMAT(sr.term_end, '%Y-%m-%d') AS term_end,
            DATE_FORMAT(sr.term_stamp_end, '%Y-%m-%d') AS term_stamp_end,
            DATE_FORMAT(${orgTimeSql('sr.completed_at')}, '%Y-%m-%d') AS completed_at,
            l.id AS lease_id, l.lease_no,
            DATE_FORMAT(l.start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(l.end_date, '%Y-%m-%d') AS end_date,
            DATE_FORMAT(l.stamp_end_date, '%Y-%m-%d') AS stamp_end_date,
            l.price, l.amount, l.invoicing, l.credits,
            u.id AS unit_id, u.name AS unit_name, u.account_name AS unit_account_name,
            p.id AS property_id, p.display_name AS property_name, p.street_address, p.district,
            p.landlord_name,
            t.id AS tenant_id, t.first_name, t.middle_name, t.last_name, t.company_name, t.id_card, t.id_type,
            t.email, t.secondary_email, t.type AS tenant_type
       FROM signature_request sr
       JOIN leasing l ON sr.lease_id = l.id
       JOIN unit u ON l.unit_id = u.id
       JOIN property p ON u.property_id = p.id
       LEFT JOIN file f ON f.id = sr.signed_file_id AND f.org_id = sr.org_id AND f.deleted_at IS NULL
       LEFT JOIN tenant t ON l.tenant_id = t.id AND t.org_id = p.org_id AND t.deleted_at IS NULL
      WHERE sr.id = ? AND sr.org_id = ? AND sr.status = 3
        AND p.org_id = ? AND l.deleted_at IS NULL
      LIMIT 1`,
    [requestId, orgId, orgId]
  );
  if (!row) return null;

  const [signers] = await pool.execute(
    `SELECT COALESCE(NULLIF(TRIM(sp.typed_name), ''), sp.signer_name) AS signer_name,
            sp.signer_name AS original_name, sp.signer_email,
            sp.tenant_id, t.company_name, t.id_card, t.id_type, t.type
       FROM signature_party sp
       JOIN signature_request sr ON sr.id = sp.request_id AND sr.org_id = ?
       LEFT JOIN tenant t ON t.id = sp.tenant_id AND t.org_id = sr.org_id AND t.deleted_at IS NULL
      WHERE sp.request_id = ? AND sp.role = 'tenant'
      ORDER BY sp.sort_order, sp.id`,
    [orgId, requestId]
  );

  const [[lease], [unit], [property], [primaryTenant]] = [
    [{
      id: row.lease_id, lease_no: row.lease_no, start_date: row.start_date, end_date: row.end_date,
      stamp_end_date: row.stamp_end_date, price: row.price, amount: row.amount,
      invoicing: row.invoicing, credits: row.credits,
    }],
    [{ id: row.unit_id, name: row.unit_name, account_name: row.unit_account_name }],
    [{
      id: row.property_id, display_name: row.property_name, street_address: row.street_address,
      district: row.district, landlord_name: row.landlord_name,
    }],
    row.tenant_id ? [{
      id: row.tenant_id, first_name: row.first_name, middle_name: row.middle_name, last_name: row.last_name,
      email: row.email, secondary_email: row.secondary_email,
      company_name: row.company_name, id_card: row.id_card, id_type: row.id_type, type: row.tenant_type,
    }] : [null],
  ];

  const needsLeaseTenants = !signers.length || signers.some(signer => signer.tenant_id == null);
  const [additionalTenants] = !needsLeaseTenants ? [[]] : await pool.execute(
    `SELECT t.id, t.first_name, t.middle_name, t.last_name, t.company_name, t.id_card, t.id_type, t.type,
            t.email, t.secondary_email
       FROM leasing_additional_tenant lat
       JOIN tenant t ON t.id = lat.tenant_id
      WHERE lat.leasing_id = ? AND t.org_id = ? AND t.deleted_at IS NULL
      ORDER BY t.id ASC`,
    [String(lease.id), orgId]
  );

  const [revisions] = await pool.execute(
    `SELECT id, DATE_FORMAT(effective_from, '%Y-%m-%d') AS effective_from, price, deleted_at
       FROM lease_revision
      WHERE lease_id = ? AND deleted_at IS NULL
      ORDER BY effective_from ASC`,
    [String(lease.id)]
  );

  const templates =
    await loadLandlordTemplates(pool, orgId, row.template_id, row.template_version, row.property_id);

  return {
    ...templates,
    tenantSource: signers.length ? 'signature_parties' : 'current_lease',
    request: {
      id: row.id, lease_id: row.lease_id, status: row.status, signature_method: row.signature_method,
      signed_file_id: row.signed_file_id, term_start: row.term_start, term_end: row.term_end,
      term_stamp_end: row.term_stamp_end, completed_at: row.completed_at,
    },
    lease,
    unit,
    property,
    tenants: signers.length
      ? resolveSignerTenants(signers, [primaryTenant, ...additionalTenants].filter(Boolean))
      : [primaryTenant, ...additionalTenants].filter(Boolean),
    revisions,
  };
}

module.exports = { loadSignedRequestContext };
