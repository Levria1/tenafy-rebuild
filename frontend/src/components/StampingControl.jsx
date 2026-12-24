'use client';

import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Col, Descriptions, Dropdown, Form, Input, Modal, Row, Select, Space, Tag, Typography, Upload, message } from 'antd';
import { stamping } from '../lib/api';
import { useAuth } from './Layout';

const { Text } = Typography;
const labels = { ready: 'Ready', preparing: 'Preparing', review_ready: 'Review in eTAX', draft_saving: 'Saving draft', draft_saved: 'Draft saved', verification_required: 'Verification needed', submission_pending: 'Submitting — verify before retry', payment_pending: 'Awaiting payment', paid: 'Paid · certificate needed', uncertain: 'Verify in IRD', failed: 'Preparation stopped', stamped: 'Stamped · paid' };
const running = ['preparing', 'review_ready', 'draft_saving', 'verification_required', 'submission_pending'];
const mutable = job => !job || (!job.filing_recorded && !job.remote_queued && ['ready', 'failed'].includes(job.status));
export const isUnpaidStamp = job => job?.status === 'payment_pending' && Boolean(job.submitted_on);
const jobLabel = job => job.remote_queued ? 'Queued on TanePayments' : isUnpaidStamp(job) ? 'Submitted · unpaid' : (labels[job.status] || job.status);
const jobColor = job => isUnpaidStamp(job) ? 'red' : ['draft_saved', 'paid', 'stamped'].includes(job.status) ? 'green'
  : ['uncertain', 'submission_pending'].includes(job.status) ? 'orange' : 'blue';
const todayInHongKong = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Hong_Kong', dateStyle: 'short' }).format(new Date());
const areas = { H: 'Hong Kong', K: 'Kowloon', N: 'New Territories' };
const idTypes = { hkid: 'HKID', passport: 'Passport', business_registration: 'Business registration' };
const money = new Intl.NumberFormat('en-HK', { style: 'currency', currency: 'HKD' });
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const showDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && !Number.isNaN(Date.parse(value)) ? date.format(new Date(value)) : '—';
const resolvedWarnings = new Set(['area_required', 'missing_id_no', 'id_type_unknown', 'missing_tenant', 'total_rent_required', 'landlord_address_review']);
const requiredFields = [
  [['signed_on'], 'Execution date'],
  [['term', 'start'], 'Tenancy start'],
  [['term', 'end'], 'Tenancy end'],
  [['rent', 'field'], 'Rent basis'],
  [['rent', 'amount'], 'Rent amount'],
  [['address', 'street'], 'Street address'],
  [['address', 'district'], 'District'],
  [['address', 'area_code'], 'IRD property area'],
  [['landlord', 'english_name'], 'Landlord legal name'],
  [['landlord', 'br_no'], 'Landlord BR number'],
  [['applicant_name'], 'Applicant name'],
];
const missingFields = values => {
  const tenantFields = (values.tenants || []).flatMap((tenant, index) => [
    [['tenants', index, 'english_name'], `Tenant ${index + 1} legal name`],
    [['tenants', index, 'id_type'], `Tenant ${index + 1} ID type`],
    [['tenants', index, 'id_no'], `Tenant ${index + 1} ID number`],
    ...(tenant?.id_type === 'passport' ? [[['tenants', index, 'correspondence_address'], `Tenant ${index + 1} correspondence address`]] : []),
  ]);
  const missing = [...requiredFields, ...tenantFields].filter(([fieldPath]) =>
    !String(fieldPath.reduce((value, key) => value?.[key], values) ?? '').trim());
  if (!values.tenants?.length) missing.push([['tenants'], 'Add a tenant from the signed agreement']);
  return missing;
};
const field = (name, label, required = true, component = <Input />) => (
  <Col xs={24} sm={12} key={JSON.stringify(name)}><Form.Item name={name} label={label} rules={required ? [{ required: true, message: 'Required' }] : []}>{component}</Form.Item></Col>
);
async function openPdf(request) {
  const res = await request();
  const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (!win) message.info('Allow the PDF preview popup or use your browser downloads.');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export default function StampingControl({ requestId, initialJob, onChange }) {
  const { hasPermission } = useAuth();
  const canEdit = hasPermission?.('LANDLORD/LEASING_EDIT');
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [job, setJob] = useState(initialJob || null);
  const [context, setContext] = useState(null);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [launchUri, setLaunchUri] = useState('');
  const [workstation, setWorkstation] = useState(null);
  const [certificate, setCertificate] = useState(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [certificateOpen, setCertificateOpen] = useState(false);
  const [recordStep, setRecordStep] = useState(null);
  const [recording, setRecording] = useState(false);
  const [recordError, setRecordError] = useState('');
  const [recordForm] = Form.useForm();
  const [fieldToFocus, setFieldToFocus] = useState(null);
  const [certForm] = Form.useForm();
  const [form] = Form.useForm();
  const values = Form.useWatch([], { form, preserve: true }) || {};
  const rentBasis = values.rent?.field;
  useEffect(() => {
    if (!detailsOpen || !fieldToFocus) return;
    form.scrollToField(fieldToFocus, { block: 'nearest', focus: true });
    form.getFieldInstance(fieldToFocus)?.focus?.();
    if (fieldToFocus.length === 1 && fieldToFocus[0] === 'tenants') {
      document.getElementById(`stamping-add-tenant-${requestId}`)?.focus();
    }
    setFieldToFocus(null);
  }, [detailsOpen, fieldToFocus, form, requestId]);
  useEffect(() => setJob(initialJob || null), [initialJob]);
  useEffect(() => {
    if (!open || !job?.id || (!job.remote_queued && !running.includes(job.status))) return undefined;
    let stopped = false, timer;
    const poll = async () => {
      try {
        const res = await stamping.job(job.id);
        if (!stopped) { setJob(res.data.data); onChange?.(res.data.data); }
      } catch { /* The displayed state remains pending; never infer payment success. */ }
      if (!stopped) timer = setTimeout(poll, 4000);
    };
    timer = setTimeout(poll, 4000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [open, job?.id, job?.status, job?.remote_queued, onChange]);
  useEffect(() => {
    if (!open || !workstation?.configured) return undefined;
    let stopped = false, timer;
    const poll = async () => {
      try {
        const { data } = await stamping.workstation();
        if (!stopped) setWorkstation(data.data);
      } catch {
        if (!stopped) setWorkstation(previous => ({ ...previous, available: false }));
      }
      if (!stopped) timer = setTimeout(poll, 6000);
    };
    timer = setTimeout(poll, 6000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [open, workstation?.configured]);

  const show = async (showCertificate = false) => {
    setOpen(true); setLoading(true); setError(''); setConfirmed(false); setLaunchUri(''); setWorkstation(null);
    setContext(null); setDetailsOpen(false); setFieldToFocus(null); setCertificateOpen(showCertificate); setCertificate(null);
    try {
      const { data } = await stamping.context(requestId);
      setContext(data.data); setJob(data.data.job); onChange?.(data.data.job);
      setWorkstation(data.data.workstation);
      const p = data.data.source_changed && mutable(data.data.job) ? data.data.payload : (data.data.reviewed_payload || data.data.payload);
      form.resetFields(); form.setFieldsValue(p);
      certForm.setFieldsValue({ instrument_reference: data.data.job?.instrument_reference, amount_paid: data.data.job?.amount_due });
    } catch (e) { setError(e.response?.data?.message || 'Unable to load this signed contract.'); }
    finally { setLoading(false); }
  };
  const startRecording = step => {
    setRecordError('');
    setRecordStep({ step, job });
  };
  const saveRecording = async values => {
    const { step, job: reviewedJob } = recordStep;
    const submitting = step === 'submission';
    setRecording(true);
    setRecordError('');
    try {
      const body = { ...values, version: Number(reviewedJob.version) };
      const res = submitting
        ? await stamping.recordSubmission(reviewedJob.id, { ...body, instrument_reference: values.instrument_reference.trim() })
        : await stamping.recordPayment(reviewedJob.id, { ...body, confirmed_payment: true });
      setJob(res.data.data); onChange?.(res.data.data);
      setRecordStep(null);
      message.success(submitting ? 'Stamp submission recorded.' : 'Stamp payment recorded.');
    } catch (e) {
      setRecordError(e.response?.data?.message || 'Could not save. Check the stamping job and try again.');
    } finally { setRecording(false); }
  };
  const focusField = fieldPath => { setDetailsOpen(true); setFieldToFocus(fieldPath); };
  const launch = async (remote) => {
    try {
      const values = await form.validateFields();
      const pick = (v, keys) => Object.fromEntries(keys.map(k => [k, v?.[k]]));
      const payload = {
        ...pick(values, ['signed_on','duplicates','applicant_name','applicant_capacity']),
        term: pick(values.term,['start','end']), rent: pick(values.rent,['field','amount']),
        landlord: pick(values.landlord,['english_name','br_no','correspondence_address']),
        address: pick(values.address,['flat','floor','block','building','estate','street','district','area_code']),
        tenants: values.tenants.map(t => pick(t,['english_name','id_type','id_no','correspondence_address'])),
      };
      if (!confirmed) { message.warning('Review the details against the signed agreement first.'); return; }
      setLoading(true);
      const res = await stamping.launch(requestId, { payload, confirmed_signed_details: true, remote });
      setJob(res.data.data.job); onChange?.(res.data.data.job); setLaunchUri(res.data.data.launch_uri || '');
      if (remote) message.success('Queued for TanePayments.');
      else window.location.href = res.data.data.launch_uri;
    } catch (e) {
      if (e.errorFields?.length) focusField(e.errorFields[0].name);
      else message.error(e.response?.data?.message || 'Unable to prepare stamping. Check the job before retrying.');
    } finally { setLoading(false); }
  };
  const uploadCertificate = async () => {
    try {
      const values = await certForm.validateFields();
      if (!certificate) { message.warning('Choose the IRD stamp certificate PDF.'); return; }
      setLoading(true);
      const body = new FormData(); Object.entries(values).forEach(([k, v]) => body.append(k, v));
      body.append('confirmed_certificate', 'true'); body.append('certificate', certificate);
      const res = await stamping.attachCertificate(job.id, body);
      setJob(res.data.data); onChange?.(res.data.data); message.success('Stamp certificate recorded.');
    } catch (e) { if (!e.errorFields) message.error(e.response?.data?.message || 'Certificate could not be verified.'); }
    finally { setLoading(false); }
  };
  const useUnitAddress = tenantIndex => {
    const { flat, floor, block, building, estate, street, district, area_code: areaCode } = form.getFieldValue('address') || {};
    const sourceAddress = context.payload.address;
    if (!street?.trim() || !district?.trim() || (!flat && !floor && sourceAddress.unit_name && !sourceAddress.confident)) {
      message.warning('Complete the unit’s property address before using it for correspondence.');
      return;
    }
    const address = [flat && `Flat ${flat}`, floor && `${floor}/F`, block && `Block ${block}`, building, estate,
      street, district, areas[areaCode]].map(value => value?.trim()).filter(Boolean);
    const uniqueAddress = address.filter((value, index) => address.findIndex(item => item.toLowerCase() === value.toLowerCase()) === index).join(', ');
    if (uniqueAddress.length > 150) {
      message.warning('The unit address is longer than 150 characters. Enter a shorter correspondence address.');
      return;
    }
    form.setFieldValue(['tenants', tenantIndex, 'correspondence_address'], uniqueAddress);
    setConfirmed(false);
  };
  const markUncertain = () => Modal.confirm({
    title: 'Stop automatic processing and verify in IRD?',
    content: 'Close the helper first. Tenafy will revoke its job access. Check eTAX for a saved draft, submitted application or payment before deciding how to continue.',
    onOk: async () => {
      const res = await stamping.markUncertain(job.id);
      setJob(res.data.data); onChange?.(res.data.data);
    },
  });
  const confirmNoFiling = () => Modal.confirm({
    title: 'Confirm no IRD filing and allow a retry?',
    content: 'Close the old eTAX window. Only continue after you have checked eTAX and confirmed there is no saved draft, submitted application or payment for this contract. Tenafy will keep the previous attempt in its history.',
    okText: 'Confirm no filing and retry',
    onOk: async () => {
      try {
        const res = await stamping.confirmNoFiling(job.id, Number(job.version));
        setJob(res.data.data); onChange?.(res.data.data);
        setConfirmed(false);
        setLaunchUri('');
        setCertificate(null);
        setCertificateOpen(false);
        certForm.resetFields();
        if (context.source_changed) { form.resetFields(); form.setFieldsValue(context.payload); }
        message.success('Job reset. Review the details before preparing it again.');
      } catch (e) {
        message.error(e.response?.data?.message || 'Unable to reset this job. Reload the stamping details.');
        throw e;
      }
    },
  });
  const locked = !mutable(job);
  const missing = context && !locked ? missingFields(values) : [];
  const sourceWarnings = (context?.payload?.warnings || []).filter(w => !resolvedWarnings.has(w.code));
  const canRecordSubmission = canEdit && !job?.submitted_on && job?.amount_due != null
    && ['review_ready', 'draft_saved', 'payment_pending', 'uncertain'].includes(job?.status);
  const canRecordPayment = canEdit && isUnpaidStamp(job);
  const canRecordCertificate = canEdit && (job?.status === 'paid'
    || (!job?.submitted_on && ['review_ready', 'draft_saved', 'payment_pending', 'uncertain'].includes(job?.status)));
  const nextStep = canRecordPayment ? 'payment' : canRecordSubmission ? 'submission' : null;
  const nextAction = nextStep === 'payment' ? 'Record payment' : 'Record submission';
  const workstationConfigured = Boolean(workstation?.configured);
  const canPrepare = confirmed && !missing.length;
  const draftFields = values.address || {};
  const options = [];
  if (!locked && workstationConfigured) options.push({ key: 'local', label: 'Save draft on this Windows PC', disabled: !canPrepare || loading, onClick: () => launch(false) });
  if (job) options.push({ key: 'xml', label: 'Export IRD XML', onClick: async () => {
    try {
      const res = await stamping.xml(job.id);
      const url = URL.createObjectURL(new Blob([res.data], { type: 'application/xml' }));
      const link = document.createElement('a');
      link.href = url; link.download = 'ird-tenancy.xml'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { message.error('Check the area, address and required details before exporting XML.'); }
  } });
  if (!job?.submitted_on && (running.includes(job?.status) || job?.status === 'payment_pending')) options.push({ key: 'verify', label: 'Verify existing application', onClick: markUncertain });
  if (job?.can_retry_without_filing && job.status !== 'uncertain') options.push({ key: 'retry', label: 'Confirm no filing and retry', onClick: confirmNoFiling });
  const optionMenu = options.length > 0 && <Dropdown menu={{ items: options }} trigger={['click']}><Button type="link">Other options</Button></Dropdown>;
  const footer = context && (
    <Space direction="vertical" size={8} style={{ display: 'flex', textAlign: 'left' }}>
      {!locked && <Checkbox checked={confirmed} disabled={loading || missing.length > 0} onChange={e => setConfirmed(e.target.checked)}>
        I checked these details against the signed agreement.
      </Checkbox>}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        {!locked && <div>
          <div aria-live="polite"><Text type="secondary">{missing.length
            ? `Complete ${missing.length} required ${missing.length === 1 ? 'field' : 'fields'} to continue.`
            : !confirmed ? 'Confirm the agreement to continue.' : workstationConfigured && !workstation.available ? 'TanePayments is offline or busy.' : 'Ready to save a draft.'}</Text></div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {workstationConfigured && (workstation.available ? <Text type="success" style={{ fontSize: 'inherit' }}>TanePayments is available. </Text> : null)}
            The helper saves the draft in eTAX for staff to retrieve later.
          </Text>
        </div>}
        <Space wrap style={{ marginLeft: 'auto' }}>
          {optionMenu}
          {!locked && <Button type="primary" loading={loading} disabled={!canPrepare || (workstationConfigured && !workstation.available)}
            onClick={() => launch(workstationConfigured)}>
            {workstationConfigured ? 'Save draft on TanePayments' : 'Save draft on this Windows PC'}
          </Button>}
          {locked && job?.status === 'uncertain' && job.can_retry_without_filing
            && <Button onClick={confirmNoFiling}>Confirm no filing and retry</Button>}
          {nextStep && !certificateOpen && <Button type="primary" onClick={() => startRecording(nextStep)}>{nextAction}</Button>}
          {canRecordCertificate && !nextStep && !certificateOpen && <Button type="primary" onClick={() => setCertificateOpen(true)}>Record stamp certificate</Button>}
          {canRecordCertificate && certificateOpen && <Button type="primary" onClick={uploadCertificate} loading={loading}>Verify and attach certificate</Button>}
          {job?.certificate_file_id && <Button onClick={() => openPdf(() => stamping.certificate(job.id)).catch(() => message.error('Unable to open certificate.'))}>View stamp certificate</Button>}
        </Space>
      </div>
    </Space>
  );
  return <>
    <Space size={4} direction={job?.submitted_on ? 'vertical' : 'horizontal'} wrap>
      {job && <Tag color={jobColor(job)}>{jobLabel(job)}</Tag>}
      {job?.submitted_on && <Text type="secondary" style={{ fontSize: 12 }}>Submitted {showDate(job.submitted_on)}</Text>}
      {job?.paid_on && <Text type="secondary" style={{ fontSize: 12 }}>Paid {showDate(job.paid_on)}</Text>}
      {isUnpaidStamp(job) && job.amount_due != null && <Text type="secondary" style={{ fontSize: 12 }}>{money.format(job.amount_due)} due</Text>}
      <Space size={4} wrap>
        {nextStep && <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => startRecording(nextStep)}>{nextAction}</Button>}
        {job?.status === 'paid' && canRecordCertificate && <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => show(true)}>Record stamp certificate</Button>}
        <Button size="small" onClick={() => show()}>{job ? 'Stamping details' : 'Prepare stamping'}</Button>
      </Space>
    </Space>
    <Modal open={open} title="Stamp this signed contract" width={920} onCancel={() => setOpen(false)} footer={footer}
      styles={{ body: { maxHeight: '65vh', overflowY: 'auto' }, footer: { borderTop: '1px solid #f0f0f0', paddingTop: 12 } }}>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {loading && !context && <Text type="secondary" role="status">Loading the signed agreement…</Text>}
      {context && <>
        <Space wrap style={{ marginBottom: 16 }}>
          <Button onClick={() => openPdf(() => stamping.document(requestId)).catch(() => message.error('Unable to open signed PDF.'))}>Review signed PDF</Button>
          {job && <Tag color={jobColor(job)}>{jobLabel(job)}</Tag>}
          {job?.instrument_reference && <Text>IRD reference: {job.instrument_reference}</Text>}
          {job?.submitted_on && <Text>Submitted {showDate(job.submitted_on)}</Text>}
          {job?.paid_on && <Text>Paid {showDate(job.paid_on)}</Text>}
          {job?.certificate_number && <Text>Certificate: {job.certificate_number}</Text>}
          {job?.amount_paid != null ? <Text>Paid: HK${Number(job.amount_paid).toFixed(2)}</Text>
            : job?.amount_due != null && <Text>IRD amount: HK${Number(job.amount_due).toFixed(2)}</Text>}
          {launchUri && <Button type="link" href={launchUri}>Open Windows helper</Button>}
        </Space>
        {context.source_changed && !locked && <Alert type="warning" message="Contract data changed. Review the latest signed document before preparing again." style={{ marginBottom: 12 }} />}
        {!locked && missing.length > 0 && <Alert type="warning" showIcon
          message={`${missing.length} required ${missing.length === 1 ? 'field needs' : 'fields need'} attention`}
          description={<Space size={[12, 0]} wrap>{missing.map(([name, text]) =>
            <Button type="link" size="small" key={name.join('.')} style={{ paddingInline: 0 }} onClick={() => focusField(name)}>{text}</Button>
          )}</Space>} style={{ marginBottom: 16 }} />}
        {locked && <Alert type={isUnpaidStamp(job) ? 'error' : 'info'} showIcon
          message={job.status === 'stamped' ? 'Stamping is complete and locked' : jobLabel(job)}
          description={job.status === 'stamped' ? 'You can view the recorded certificate and filing details.'
            : job.remote_queued ? 'The helper will open eTAX on TanePayments. Unclaimed requests expire after five minutes.'
            : isUnpaidStamp(job) ? 'Pay in eTAX, then record the payment here.'
            : job.status === 'paid' ? 'Attach the IRD stamp certificate to complete this filing.'
            : job.status === 'review_ready' ? 'Review and submit in eTAX on the PC that prepared it. Record the submission here once eTAX accepts it.'
            : job.status === 'draft_saved' ? 'Open Retrieve Records in eTAX under the account that saved the draft. After submitting in eTAX, record the submission here.'
            : job.status === 'draft_saving' ? 'Waiting for eTAX to confirm the draft was saved.'
            : job.status === 'preparing' ? 'The helper is filling and checking the application on the Windows PC.'
            : 'Check eTAX for a saved draft, submitted application or payment before preparing another attempt.'}
          style={{ marginBottom: 12 }} />}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <div>
            <Text strong>Review agreement details</Text>
            {!locked && !missing.length && <div><Text type="secondary">All required fields are filled. Compare these details with the signed PDF.</Text></div>}
          </div>
          <Button type="link" size="small" aria-expanded={detailsOpen} onClick={() => setDetailsOpen(previous => !previous)}>
            {detailsOpen ? 'Hide details' : locked ? 'View all details' : 'View or edit all details'}
          </Button>
        </div>
        <Descriptions bordered size="small" layout="vertical" column={{ xs: 1, sm: 3 }} style={{ marginBottom: detailsOpen ? 16 : 0 }}>
          <Descriptions.Item label="Tenancy and rent">
            <div>{showDate(values.term?.start)} – {showDate(values.term?.end)}</div>
            {values.rent?.amount && <div>{money.format(Number(values.rent.amount))} {rentBasis === 'total' ? 'total rent' : 'per month'}</div>}
            <Text type="secondary">Signed {showDate(values.signed_on)}</Text>
          </Descriptions.Item>
          <Descriptions.Item label="Property">
            <div>{[draftFields.flat && `Flat ${draftFields.flat}`, draftFields.floor && `${draftFields.floor}/F`, draftFields.building].filter(Boolean).join(', ')}</div>
            <div>{draftFields.street}</div>
            <Text type="secondary">{[draftFields.district, areas[draftFields.area_code]].filter(Boolean).join(' · ')}</Text>
          </Descriptions.Item>
          <Descriptions.Item label="Parties">
            <div>Landlord · {values.landlord?.english_name || '—'}</div>
            {(values.tenants || []).map((tenant, index) => <div key={index}>
              <div>Tenant · {tenant?.english_name || '—'}</div>
              {tenant?.id_type && tenant.id_no && <Text type="secondary">{idTypes[tenant.id_type]} · ending {String(tenant.id_no).replace(/[^a-z0-9]/gi, '').slice(-4)}</Text>}
            </div>)}
          </Descriptions.Item>
        </Descriptions>
        {detailsOpen && sourceWarnings.length > 0 && <Alert type="info" showIcon message="Check the source details"
          description={<ul style={{ marginBlock: 4, paddingInlineStart: 20 }}>{sourceWarnings.map((w, index) =>
            <li key={`${w.code}-${index}`}>{w.message}</li>)}</ul>} style={{ marginBottom: 12 }} />}
        <Form hidden={!detailsOpen} name={`stamping-${requestId}`} form={form} layout="vertical" disabled={locked} onValuesChange={() => setConfirmed(false)}>
          <Form.Item name="duplicates" hidden><Input /></Form.Item>
          <Form.Item name="applicant_capacity" hidden><Input /></Form.Item>
          <p style={{ marginBottom: 12 }}><Text type="secondary">Signed duplicates: 0 · Applicant capacity: Landlord</Text></p>
          <Row gutter={16}>
            {field('signed_on', 'Execution date on signed agreement', true, <Input type="date" />)}
            {field(['term','start'], 'Signed tenancy start', true, <Input type="date" />)}
            {field(['term','end'], 'Signed tenancy end (including any signed stamped-term override)', true, <Input type="date" />)}
            {field(['rent','field'], 'IRD rent basis', true, <Select options={[{ value:'monthly',label:'Monthly rent' },{ value:'total',label:'Total rent for the full signed term' }]} />)}
            {field(['rent','amount'], rentBasis === 'total' ? 'Total rent for the full signed term' : 'Rent amount for that basis', true, <Input type="number" min="0.01" step="0.01" />)}
            {['flat','floor','block','building','estate'].map(k => field(['address',k], k[0].toUpperCase()+k.slice(1),false))}
            {field(['address','street'], 'Street')}{field(['address','district'], 'District')}
            {field(['address','area_code'], 'IRD property area',true,<Select options={[{value:'H',label:'Hong Kong'},{value:'K',label:'Kowloon'},{value:'N',label:'New Territories'}]} />)}
            {field(['landlord','english_name'], 'Landlord legal English name')}
            {field(['landlord','br_no'], 'Landlord eight-digit BR number')}
            <Col xs={24} sm={12}><Form.Item name={['landlord','correspondence_address']} label="Landlord’s registered address"
              extra="Check the signed PDF if eTAX asks for this address."><Input /></Form.Item></Col>
            {field('applicant_name', 'Applicant name')}
          </Row>
          <Form.List name="tenants">{(fields, {add,remove}) => <>{fields.map(f => <div key={f.key} style={{border:'1px solid #eee',padding:12,marginBottom:12}}>
            <Text strong>Tenant {f.name+1}</Text>
            <Row gutter={16}>
              {field([f.name,'english_name'], 'Legal English name')}
              {field([f.name,'id_type'], 'ID type',true,<Select options={[{value:'hkid',label:'HKID'},{value:'passport',label:'Passport'},{value:'business_registration',label:'Business Registration'}]} />)}
              {field([f.name,'id_no'], 'ID number')}
              <Col xs={24} sm={12}>
                <Form.Item name={[f.name,'correspondence_address']} label="Correspondence address (required for passport holders)"
                  dependencies={[[ 'tenants', f.name, 'id_type' ]]}
                  rules={[
                    ({ getFieldValue }) => ({ required: getFieldValue(['tenants', f.name, 'id_type']) === 'passport', whitespace: true, message: 'Enter a correspondence address.' }),
                    { max: 150, message: 'Use up to 150 characters.' },
                  ]}
                  extra={!locked && <Button type="link" size="small" onClick={() => useUnitAddress(f.name)}>Use unit address</Button>}>
                  <Input />
                </Form.Item>
              </Col>
            </Row>
            {!locked && fields.length>1 && <Button danger size="small" onClick={()=>remove(f.name)}>Remove party</Button>}
          </div>)}{!locked && fields.length<4 && <Button id={`stamping-add-tenant-${requestId}`} style={{marginBottom:12}} onClick={()=>add({english_name:'',id_type:undefined,id_no:''})}>
            {fields.length ? 'Add joint tenant from signed document' : 'Add tenant from signed document'}
          </Button>}</>}</Form.List>
        </Form>
        {canRecordCertificate && certificateOpen && <div style={{marginTop:20,borderTop:'1px solid #f0f0f0',paddingTop:12}}>
          <Text strong>Record stamp certificate</Text>
          <p>After manual filing and payment in eTAX, verify that the certificate belongs to this signed contract.</p>
          <Form form={certForm} layout="vertical"><Row gutter={16}>
            {field('instrument_reference','IRD instrument reference')}{field('certificate_number','Stamp certificate number')}
            {field('amount_paid','Amount paid',true,<Input type="number" step="0.01" />)}
          </Row></Form>
          <Upload accept="application/pdf" maxCount={1} beforeUpload={file=>{setCertificate(file);return false;}} onRemove={()=>setCertificate(null)}><Button>Choose IRD certificate PDF</Button></Upload>
        </div>}
      </>}
    </Modal>
    {recordStep && <Modal open title={recordStep.step === 'submission' ? 'Record eTAX submission' : 'Record stamp duty payment'}
      okText={recordStep.step === 'submission' ? 'Save submission' : 'Confirm payment'}
      confirmLoading={recording} onOk={() => recordForm.submit()} onCancel={() => !recording && setRecordStep(null)}>
      {recordError && <Alert type="error" showIcon message={recordError} style={{ marginBottom: 12 }} />}
      {recordStep.step === 'submission' ? <p>Enter the filing details after eTAX accepts the submission.</p> : <>
        <p>Confirm only after paying this stamp duty in eTAX.</p>
        <Descriptions size="small" column={1} style={{ marginBottom: 12 }}>
          <Descriptions.Item label="IRD reference">{recordStep.job.instrument_reference}</Descriptions.Item>
          <Descriptions.Item label="Submitted">{showDate(recordStep.job.submitted_on)}</Descriptions.Item>
          <Descriptions.Item label="Stamp duty">{money.format(recordStep.job.amount_due)}</Descriptions.Item>
        </Descriptions>
      </>}
      <Form form={recordForm} preserve={false} layout="vertical" onFinish={saveRecording}
        initialValues={{ submitted_on: todayInHongKong(), paid_on: todayInHongKong(), instrument_reference: recordStep.job.instrument_reference }}>
        {recordStep.step === 'submission' ? <>
          <Form.Item name="submitted_on" label="Submitted on" rules={[{ required: true }]}><Input type="date" max={todayInHongKong()} /></Form.Item>
          <Form.Item name="instrument_reference" label="IRD instrument reference" rules={[{ required: true, whitespace: true }]}><Input maxLength={64} /></Form.Item>
        </> : <Form.Item name="paid_on" label="Paid on" rules={[{ required: true }]}><Input type="date" min={recordStep.job.submitted_on} max={todayInHongKong()} /></Form.Item>}
      </Form>
    </Modal>}
  </>;
}
