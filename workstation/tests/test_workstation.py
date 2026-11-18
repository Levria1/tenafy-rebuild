import base64
import copy
import html
import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

from tenafy_stamp.browser import BrowserRunner, formatted, money, reference, validate_profile
from tenafy_stamp.security import HelperError, launch_ticket, server_origin, trusted_portal
from tenafy_stamp.cli import ticket_org
from tenafy_stamp.api import Api

ROOT=Path(__file__).resolve().parents[2]
PAYLOAD={'request_id':'500','lease_id':'400','lease_no':'FIXTURE','signed_on':'2026-11-18','duplicates':0,
 'signed_pdf_url':'/fake/document','applicant_name':'Fixture & Company','applicant_capacity':'landlord',
 'term':{'start':'2026-12-01','end':'2027-11-30'},'rent':{'field':'total','amount':228000},
 'address':{'flat':'A','floor':'5','street':'15 Example Street','district':'Wan Chai','area_code':'H'},
 'landlord':{'english_name':'Fixture & Company','br_no':'12345678'},
 'tenants':[{'english_name':'Fixture Person','id_type':'passport','id_no':'X1234567'}]}


class SecurityTests(unittest.TestCase):
 def test_api_refuses_redirects_and_does_not_retry_failed_mutations(self):
  counts={'posts':0,'redirected':0}
  class Handler(BaseHTTPRequestHandler):
   def log_message(self,*args):pass
   def do_POST(self):
    self.rfile.read(int(self.headers.get('Content-Length','0')))
    counts['posts']+=1
    self.send_response(302 if self.path.endswith('/claim') else 503)
    self.send_header('Location','/leaked');self.end_headers()
   def do_GET(self):
    counts['redirected']+=1;self.send_response(200);self.end_headers()
  server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
  thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
  try:
   api=Api(f'http://127.0.0.1:{server.server_port}',testing=True)
   with self.assertRaisesRegex(HelperError,'api_redirect_refused'):api.claim('synthetic')
   with self.assertRaisesRegex(HelperError,'tenafy_request_failed_check_job'):api.event('submission_pending')
   self.assertEqual(counts,{'posts':2,'redirected':0})
  finally:server.shutdown();server.server_close();thread.join()

 def test_uri_and_origin_are_pinned_and_do_not_accept_redirects_or_ambiguous_tokens(self):
  token='e30.'+base64.urlsafe_b64encode(json.dumps({'orgId':'1'}).encode()).decode().rstrip('=')+'.sig'
  self.assertEqual(launch_ticket('tenafy-stamp://run?ticket='+token),token)
  self.assertEqual(ticket_org(token),'1')
  for uri in ['https://evil.example/run?ticket='+token,'tenafy-stamp://run?ticket='+token+'&ticket='+token,'tenafy-stamp://run?ticket='+token+'&server=https://evil.example','tenafy-stamp://else?ticket='+token]:
   with self.assertRaises(HelperError):launch_ticket(uri)
  for origin in ['http://remote.example','https://trusted.example@evil.example','https://trusted.example/path']:
   with self.assertRaises(HelperError):server_origin(origin)
  self.assertTrue(trusted_portal('https://itp.etax.ird.gov.hk/form'))
  self.assertFalse(trusted_portal('https://itp.etax.ird.gov.hk.evil.example/form'))
  self.assertFalse(trusted_portal('https://ird.gov.hk.evil.example'))
  self.assertFalse(trusted_portal('http://etax.ird.gov.hk/'))
  self.assertFalse(trusted_portal('https://etax.ird.gov.hk:8443/'))

 def test_unmapped_profile_and_ambiguous_money_references_fail_closed(self):
  example=json.loads((ROOT/'workstation/portal.example.json').read_text())
  with self.assertRaises(HelperError):validate_profile(example)
  example['verified']=True
  with self.assertRaises(HelperError):validate_profile(example)
  self.assertEqual(money('HK$1,234.50'),'1234.50')
  self.assertEqual(formatted(0),'0')
  self.assertEqual(formatted('A123456(3)','hkid_body'),'A123456')
  self.assertEqual(formatted('A123456(3)','hkid_checkdigit'),'3')
  for v in ['570 and 285','no amount','-570.00','(570.00)']:
   with self.assertRaises(HelperError):money(v)
  with self.assertRaises(HelperError):reference('----')

 def test_generated_xml_validates_against_ird_dtd_and_keeps_all_parties(self):
  from lxml import etree
  script="const fs=require('fs');const {buildStampingXml}=require('./backend/src/services/stampingXml');process.stdout.write(buildStampingXml(JSON.parse(fs.readFileSync(0,'utf8'))));"
  p=copy.deepcopy(PAYLOAD);p['tenants'] += [{'english_name':'Additional Person','id_type':'hkid','id_no':'A123456(3)'}]
  result=subprocess.run(['node','-e',script],input=json.dumps(p),text=True,cwd=ROOT,capture_output=True,check=True)
  tree=etree.fromstring(result.stdout.encode(),etree.XMLParser(resolve_entities=False,no_network=True))
  # The published DTD repeats four optional elements, which libxml flags as
  # non-deterministic. Expand to the equivalent nested 0..4 grammar; no field
  # names, order or cardinality are relaxed.
  text=(ROOT/'workstation/tests/fixtures/tenancy.dtd').read_text()
  for element in ['LANDLORD_INFO','TENANT_INFO']:
   text=text.replace(', '.join([element+'?']*4),f'({element},({element},({element},{element}?)?)?)?')
  dtd=etree.DTD(io.StringIO(text))
  self.assertTrue(dtd.validate(tree),str(dtd.error_log))
  self.assertEqual(len(tree.findall('.//TENANT_INFO')),2)
  self.assertEqual(tree.findtext('.//LANDLORD_INFO/ENGLISH_NAME_L1'),'Fixture & Company')
  self.assertEqual(tree.findtext('.//TENANT_INFO[2]/ID'),'A123456')
  self.assertEqual(tree.findtext('.//TENANT_INFO[2]/ID_CD'),'3')


REVIEW_PATHS=['signed_on','term.start','term.end','rent.amount','landlord.english_name','address','tenants.*.english_name','tenants.*.id_no','tenants.*.id_type','landlord.br_no','rent.field','duplicates','applicant_name','applicant_capacity']


class Portal:
 def __init__(self):
  self.submissions=0;self.payments=0;self.login=None;self.form={};self.tamper=False
  portal=self
  class Handler(BaseHTTPRequestHandler):
   def log_message(self,*args):pass
   def send(self,text,kind='text/html'):
    body=text.encode() if isinstance(text,str) else text
    self.send_response(200);self.send_header('Content-Type',kind);self.end_headers();self.wfile.write(body)
   def do_GET(self):
    if self.path=='/':
     self.send('''<form id="login"><label>TIN<input name="tin"></label><label>Password<input type="password" name="password"></label><button>Login</button></form><script>login.onsubmit=async(e)=>{e.preventDefault();await fetch('/login',{method:'POST',body:new URLSearchParams(new FormData(login))});location='/form'}</script>''')
    elif self.path=='/form':
     keys=REVIEW_PATHS
     fields=''.join(f'<label>{k}<input name="{k}"></label>' for k in keys)
     self.send('<form id="details">'+fields+'''<button>Review</button></form><script>details.onsubmit=async(e)=>{e.preventDefault();await fetch('/details',{method:'POST',body:new URLSearchParams(new FormData(details))});location='/review'}</script>''')
    elif self.path=='/review':
     values=dict(portal.form)
     if portal.tamper:values['rent.amount']='999.00'
     fields=''.join(f'<span id="v{i}">{html.escape(values[k])}</span>' for i,k in enumerate(values))
     self.send(fields+'''<span id="amount">HK$570.00</span><button id="sign-submit" onclick="fetch('/submit',{method:'POST'}).then(()=>location='/payment')">Sign &amp; Submit</button>''')
    elif self.path=='/payment':
     self.send('''<span id="irn">IRN1001</span><button id="pay" onclick="fetch('/pay',{method:'POST'}).then(()=>location='/receipt')">Pay now</button>''')
    elif self.path=='/receipt':
     self.send('''<span id="number">CERT1001</span><a href="/certificate.pdf" download>Download Stamp Certificate</a>''')
    elif self.path=='/certificate.pdf':self.send(b'%PDF-1.7\nSynthetic fixture certificate', 'application/pdf')
    else:self.send('missing')
   def do_POST(self):
    data=self.rfile.read(int(self.headers.get('Content-Length','0'))).decode()
    if self.path=='/login':portal.login={k:v[0] for k,v in parse_qs(data).items()}
    if self.path=='/details':portal.form={k:v[0] for k,v in parse_qs(data).items()}
    if self.path=='/submit':portal.submissions+=1
    if self.path=='/pay':portal.payments+=1
    self.send('ok','text/plain')
  self.server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
  self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
  self.url='http://127.0.0.1:'+str(self.server.server_port)
 def close(self):self.server.shutdown();self.server.server_close();self.thread.join()


def profile(portal):
 paths=REVIEW_PATHS
 fmt=lambda key:'dmy' if key in paths[:3] else 'money' if key=='rent.amount' else 'address' if key=='address' else None
 prepare=[{'action':'fill','locator':{'label':'TIN'},'path':'$tin'}, {'action':'fill','locator':{'label':'Password'},'path':'$password'}, {'action':'click','locator':{'role':'button','name':'Login'}}]
 for key in paths:
  prepare.append({'action':'fill','locator':{'label':key},'path':key.replace('*','0'),'format':fmt(key)})
 prepare.append({'action':'click','locator':{'role':'button','name':'Review'}})
 checks=[{'path':key,'format':fmt(key),'locator':{'css':f'#v{i}'}} for i,key in enumerate(paths)]
 return {'verified':True,'start_url':portal.url+'/','irreversible_selectors':['#sign-submit'],
  'prepare_steps':prepare,'submit_steps':[{'action':'click','locator':{'css':'#sign-submit'}}],
  'review_checks':checks,'amount_due':{'css':'#amount'},'instrument_reference':{'css':'#irn'},
  'certificate_number':{'css':'#number'},'certificate_download':{'role':'link','name':'Download Stamp Certificate'},'timeout_ms':5000,'payment_wait_ms':5000}


class FakeApi:
 def __init__(self,portal,page):self.portal=portal;self.page=page;self.events=[];self.saved=None
 def event(self,status,**details):
  self.events.append((status,details))
  if status=='payment_pending':
   assert self.portal.payments==0
   self.page.locator('#pay').click()  # Simulated staff payment, not a helper action.
 def certificate(self,data,**details):self.saved=(data,details)


class BrowserTests(unittest.TestCase):
 def setUp(self):
  from playwright.sync_api import sync_playwright
  self.portal=Portal();self.p=sync_playwright().start();self.browser=self.p.chromium.launch(headless=True)
  self.page=self.browser.new_page();self.temp=tempfile.TemporaryDirectory()
 def tearDown(self):self.browser.close();self.p.stop();self.portal.close();self.temp.cleanup()
 def test_automatic_login_filling_review_gate_and_certificate_return(self):
  api=FakeApi(self.portal,self.page)
  def staff_review(runner):
   self.assertEqual(self.portal.submissions,0)
   self.assertEqual(api.events[-1][0],'review_ready')
   self.page.locator('#sign-submit').click()
   self.assertEqual(self.portal.submissions,0)  # Guard blocks irreversible action before review.
   self.page.locator('#tenafy-approve').evaluate('(e)=>e.click()')
   self.assertFalse(bool(self.page.evaluate('window.__tenafyStaffClicked')))
   self.page.locator('#tenafy-approve').click()
  runner=BrowserRunner(self.page,api,copy.deepcopy(PAYLOAD),profile(self.portal),{'tin':'SYNTHETIC','password':'not-a-real-password'},Path(self.temp.name),testing=True,on_review=staff_review)
  runner.run()
  self.assertEqual(self.portal.login,{'tin':'SYNTHETIC','password':'not-a-real-password'})
  self.assertEqual(self.portal.submissions,1);self.assertEqual(self.portal.payments,1)
  self.assertEqual([e[0] for e in api.events],['review_ready','submission_pending','payment_pending'])
  self.assertEqual(api.saved[1],{'reference':'IRN1001','number':'CERT1001','amount':'570.00'})
  self.assertEqual(runner.status,'stamped')
 def test_review_mismatch_never_submits_or_pays(self):
  self.portal.tamper=True;api=FakeApi(self.portal,self.page)
  runner=BrowserRunner(self.page,api,copy.deepcopy(PAYLOAD),profile(self.portal),{'tin':'SYNTHETIC','password':'not-a-real-password'},Path(self.temp.name),testing=True)
  with self.assertRaisesRegex(HelperError,'portal_preparation_failed'):runner.run()
  self.assertEqual(self.portal.submissions,0);self.assertEqual(self.portal.payments,0)
  self.assertEqual(api.events[-1][0],'failed')
 def test_interruption_after_submission_becomes_uncertain_and_does_not_resubmit(self):
  api=FakeApi(self.portal,self.page);p=profile(self.portal)
  p['instrument_reference']={'css':'#missing-reference'}
  runner=BrowserRunner(self.page,api,copy.deepcopy(PAYLOAD),p,{'tin':'SYNTHETIC','password':'not-a-real-password'},Path(self.temp.name),testing=True,on_review=lambda r:self.page.locator('#tenafy-approve').click())
  with self.assertRaisesRegex(HelperError,'check_existing_ird_application'):runner.run()
  self.assertEqual(self.portal.submissions,1);self.assertEqual(self.portal.payments,0)
  self.assertEqual(api.events[-1][0],'uncertain')


if __name__=='__main__':unittest.main()
