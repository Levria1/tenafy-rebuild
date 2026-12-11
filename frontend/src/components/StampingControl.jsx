'use client';

import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Col, Form, Input, InputNumber, Modal, Row, Select, Space, Tag, Typography, Upload, message } from 'antd';
import { stamping } from '../lib/api';

const { Text } = Typography;
const labels = { ready: 'Ready', preparing: 'Preparing', review_ready: 'Review in eTAX', verification_required: 'Verification needed', submission_pending: 'Submitting — verify before retry', payment_pending: 'Awaiting payment', uncertain: 'Verify in IRD', failed: 'Preparation stopped', stamped: 'Stamped' };
const running = ['preparing', 'review_ready', 'verification_required', 'submission_pending', 'payment_pending'];
const mutable = job => !job || (!job.filing_recorded && !job.remote_queued && ['ready', 'failed'].includes(job.status));
const jobLabel = job => job.remote_queued ? 'Queued on TaneStaff' : (labels[job.status] || job.status);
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
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [job, setJob] = useState(initialJob || null);
  const [context, setContext] = useState(null);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [launchUri, setLaunchUri] = useState('');
  const [workstation, setWorkstation] = useState(null);
  const [certificate, setCertificate] = useState(null);
  const [certForm] = Form.useForm();
  const [form] = Form.useForm();
  const rentBasis = Form.useWatch(['rent', 'field'], form);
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

  const show = async () => {
    setOpen(true); setLoading(true); setError(''); setConfirmed(false); setLaunchUri(''); setWorkstation(null);
    try {
      const { data } = await stamping.context(requestId);
      setContext(data.data); setJob(data.data.job);
      setWorkstation(data.data.workstation);
      const p = data.data.source_changed ? data.data.payload : (data.data.reviewed_payload || data.data.payload);
      form.resetFields(); form.setFieldsValue(p);
      certForm.setFieldsValue({ instrument_reference: data.data.job?.instrument_reference, amount_paid: data.data.job?.amount_due });
    } catch (e) { setError(e.response?.data?.message || 'Unable to load this signed contract.'); }
    finally { setLoading(false); }
  };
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
      if (remote) message.success('Queued for TaneStaff.');
      else window.location.href = res.data.data.launch_uri;
    } catch (e) {
      if (!e.errorFields) message.error(e.response?.data?.message || 'Unable to prepare stamping. Check the job before retrying.');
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
    const areas = { H: 'Hong Kong', K: 'Kowloon', N: 'New Territories' };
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
        certForm.resetFields();
        message.success('Job reset. Review the details before preparing it again.');
      } catch (e) {
        message.error(e.response?.data?.message || 'Unable to reset this job. Reload the stamping details.');
        throw e;
      }
    },
  });
  const locked = !mutable(job);
  return <>
    <Space size={4} wrap>
      {job && <Tag color={job.status === 'stamped' ? 'green' : ['uncertain', 'submission_pending'].includes(job.status) ? 'orange' : 'blue'}>{jobLabel(job)}</Tag>}
      <Button size="small" onClick={show}>{job ? 'Stamping details' : 'Prepare stamping'}</Button>
    </Space>
    <Modal open={open} title="Stamp this signed contract" width={920} onCancel={() => setOpen(false)} footer={null} destroyOnClose={false}>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {context && <>
        <Space wrap style={{ marginBottom: 16 }}>
          <Button onClick={() => openPdf(() => stamping.document(requestId)).catch(() => message.error('Unable to open signed PDF.'))}>Review signed PDF</Button>
          {job && <Tag color={job.status === 'stamped' ? 'green' : 'blue'}>{jobLabel(job)}</Tag>}
          {job?.instrument_reference && <Text>IRD reference: {job.instrument_reference}</Text>}
          {job?.certificate_number && <Text>Certificate: {job.certificate_number}</Text>}
          {job?.amount_paid != null ? <Text>Paid: HK${Number(job.amount_paid).toFixed(2)}</Text>
            : job?.amount_due != null && <Text>IRD amount: HK${Number(job.amount_due).toFixed(2)}</Text>}
          {job?.certificate_file_id && <Button onClick={() => openPdf(() => stamping.certificate(job.id)).catch(() => message.error('Unable to open certificate.'))}>View stamp certificate</Button>}
        </Space>
        {context.source_changed && <Alert type="warning" message="Contract data changed. Review the latest signed document before preparing again." style={{ marginBottom: 12 }} />}
        {!!context.payload?.warnings?.length && <Alert type="warning" showIcon message="Check the source details" description={<ul>{context.payload.warnings.map(w => <li key={w.code}>{w.message}</li>)}</ul>} style={{ marginBottom: 12 }} />}
        {locked && <Alert type="info" showIcon
          message={job.status === 'stamped' ? 'Stamping is complete and locked' : job.remote_queued ? 'Waiting for TaneStaff to pick up this job' : 'This contract already has an attempt'}
          description={job.status === 'stamped' ? 'You can view the recorded certificate and filing details.'
            : job.remote_queued ? 'The request expires after five minutes if it is not picked up.'
            : 'Check eTAX for a saved draft, submitted application or payment before preparing another attempt.'}
          style={{ marginBottom: 12 }} />}
        <Form form={form} layout="vertical" disabled={locked} onValuesChange={() => setConfirmed(false)}>
          <Row gutter={16}>
            {field('signed_on', 'Execution date on signed agreement', true, <Input type="date" />)}
            {field('duplicates', 'Signed duplicates (Windows helper supports 0)', true, <InputNumber disabled min={0} max={0} precision={0} />)}
            {field(['term','start'], 'Signed tenancy start', true, <Input type="date" />)}
            {field(['term','end'], 'Signed tenancy end (including any signed stamped-term override)', true, <Input type="date" />)}
            {field(['rent','field'], 'IRD rent basis', true, <Select options={[{ value:'monthly',label:'Monthly rent' },{ value:'total',label:'Total rent for the full signed term' }]} />)}
            {field(['rent','amount'], rentBasis === 'total' ? 'Total rent for the full signed term' : 'Rent amount for that basis', true, <Input type="number" min="0.01" step="0.01" />)}
            {['flat','floor','block','building','estate'].map(k => field(['address',k], k[0].toUpperCase()+k.slice(1),false))}
            {field(['address','street'], 'Street')}{field(['address','district'], 'District')}
            {field(['address','area_code'], 'IRD property area',true,<Select options={[{value:'H',label:'Hong Kong'},{value:'K',label:'Kowloon'},{value:'N',label:'New Territories'}]} />)}
            {field(['landlord','english_name'], 'Landlord legal English name')}
            {field(['landlord','br_no'], 'Landlord eight-digit BR number')}
            {field(['landlord','correspondence_address'], 'Landlord’s registered address',false)}
            {field('applicant_name', 'Applicant name')}
            {field('applicant_capacity', 'Applicant capacity',true,<Select disabled options={[{value:'landlord',label:'Landlord'}]} />)}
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
          </div>)}{!locked && fields.length<4 && <Button style={{marginBottom:12}} onClick={()=>add({english_name:'',id_type:undefined,id_no:''})}>Add joint tenant from signed document</Button>}</>}</Form.List>
        </Form>
        {!locked && <>
          <Checkbox checked={confirmed} onChange={e => setConfirmed(e.target.checked)}>I checked these details, including execution date, tenancy term, parties and rent, against this signed document.</Checkbox>
          <Space wrap style={{marginTop:16}}>
            {workstation?.configured && <Button type="primary" loading={loading} disabled={!confirmed || !workstation.available} onClick={() => launch(true)}>Prepare on TaneStaff</Button>}
            <Button type={workstation?.configured ? 'default' : 'primary'} loading={loading} disabled={!confirmed} onClick={() => launch(false)}>Prepare on this Windows PC</Button>
            {launchUri && <a href={launchUri}>Open Windows helper</a>}
          </Space>
          {workstation?.configured && <p><Text type="secondary">TaneStaff {workstation.available ? 'is available.' : 'is offline or busy.'}</Text></p>}
          <p><Text type="secondary">Use total rent for terms up to one year and fixed monthly rent for longer terms. The helper stops at Sign &amp; Submit. Launches expire after five minutes if unused.</Text></p>
        </>}
        {job && <Space wrap style={{marginTop:12}}>
          <Button onClick={async () => {
            try { const res=await stamping.xml(job.id);const url=URL.createObjectURL(new Blob([res.data],{type:'application/xml'}));const a=document.createElement('a');a.href=url;a.download='ird-tenancy.xml';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000); }
            catch { message.error('Check the area/address and required details before exporting XML.'); }
          }}>Export IRD XML</Button>
          {running.includes(job.status) && <Button danger onClick={markUncertain}>Verify existing application</Button>}
          {job.can_retry_without_filing && <Button onClick={confirmNoFiling}>Confirm no filing and retry</Button>}
        </Space>}
        {job && ['review_ready','payment_pending','uncertain'].includes(job.status) && <div style={{marginTop:20,borderTop:'1px solid #eee',paddingTop:12}}>
          <Text strong>Record an existing stamp certificate</Text>
          <p>After manual filing and payment in eTAX, verify that the certificate belongs to this signed contract.</p>
          <Form form={certForm} layout="vertical"><Row gutter={16}>
            {field('instrument_reference','IRD instrument reference')}{field('certificate_number','Stamp certificate number')}
            {field('amount_paid','Amount paid',true,<Input type="number" step="0.01" />)}
          </Row></Form>
          <Upload accept="application/pdf" maxCount={1} beforeUpload={file=>{setCertificate(file);return false;}} onRemove={()=>setCertificate(null)}><Button>Choose IRD certificate PDF</Button></Upload>
          <Button style={{marginTop:12}} onClick={uploadCertificate} loading={loading}>Verify and attach certificate</Button>
        </div>}
      </>}
    </Modal>
  </>;
}
