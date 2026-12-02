from __future__ import annotations

import json
import re
import textwrap
from datetime import date
from decimal import Decimal
from pathlib import Path
from time import monotonic
from .security import HelperError, trusted_portal

REQUIRED_REVIEW = {'signed_on', 'term.start', 'term.end', 'rent.amount',
                   'rent.field', 'duplicates', 'landlord.english_name', 'landlord.br_no',
                   'address', 'tenants.*.english_name', 'tenants.*.id_no',
                   'tenants.*.id_type', 'applicant_name', 'applicant_capacity'}
ACTIONS = {'goto', 'click', 'fill', 'select', 'radio', 'check', 'wait', 'upload_xml', 'repeat'}


def validate_profile(profile: dict, *, testing: bool = False) -> None:
    if profile.get('verified') is not True or 'REPLACE_' in json.dumps(profile):
        raise HelperError('portal_walkthrough_required')
    if not trusted_portal(profile.get('start_url', ''), testing=testing):
        raise HelperError('untrusted_portal_origin')
    if not profile.get('irreversible_selectors') or not profile.get('prepare_steps') or not profile.get('submit_steps'):
        raise HelperError('portal_profile_incomplete')
    if not REQUIRED_REVIEW <= {c.get('path') for c in profile.get('review_checks', [])}:
        raise HelperError('portal_review_checks_incomplete')
    if any(not profile.get(k) for k in ('amount_due', 'instrument_reference', 'certificate_number', 'certificate_download')):
        raise HelperError('portal_receipt_mapping_incomplete')
    if profile.get('instrument_reference_stage', 'before_payment') not in ('before_payment', 'certificate'):
        raise HelperError('invalid_instrument_reference_stage')

    def check_steps(steps, depth=0):
        if depth > 2 or not isinstance(steps, list) or len(steps) > 200:
            raise HelperError('invalid_portal_steps')
        for s in steps:
            if s.get('action') not in ACTIONS:
                raise HelperError('invalid_portal_action')
            if s['action'] == 'goto' and not trusted_portal(s.get('url', ''), testing=testing):
                raise HelperError('untrusted_portal_origin')
            if s['action'] == 'repeat':
                if s.get('path') != 'tenants':
                    raise HelperError('invalid_repeat_source')
                check_steps(s.get('steps'), depth+1)
    check_steps(profile['prepare_steps'])
    check_steps(profile['submit_steps'])


def value_at(payload, path, local=None):
    parts = path.split('.')
    value = local if parts[0] in ('tenant', 'index') else payload
    for part in parts:
        value = value[int(part)] if isinstance(value, list) else value[part]
    return value


def formatted(value, fmt=None):
    if fmt == 'property_area':
        if not isinstance(value, dict):
            raise HelperError('property_area_required')
        explicit = str(value.get('area_code') or value.get('area') or '').strip().casefold()
        areas = {
            'h': 'Hong Kong', 'hk': 'Hong Kong', 'hong kong': 'Hong Kong',
            'hong kong island': 'Hong Kong', '香港': 'Hong Kong', '香港島': 'Hong Kong',
            'k': 'Kowloon', 'kowloon': 'Kowloon', '九龍': 'Kowloon',
            'n': 'New Territories', 'nt': 'New Territories',
            'new territories': 'New Territories', '新界': 'New Territories',
        }
        if explicit:
            if explicit not in areas:
                raise HelperError('property_area_required')
            return areas[explicit]
        district = re.sub(r'\s+', ' ', str(value.get('district') or '').strip().casefold())
        districts = {
            'central and western': 'Hong Kong', 'wan chai': 'Hong Kong',
            'eastern': 'Hong Kong', 'southern': 'Hong Kong',
            'kowloon city': 'Kowloon', 'kwun tong': 'Kowloon',
            'sham shui po': 'Kowloon', 'wong tai sin': 'Kowloon',
            'yau tsim mong': 'Kowloon',
            'islands': 'New Territories', 'kwai tsing': 'New Territories',
            'north': 'New Territories', 'sai kung': 'New Territories',
            'sha tin': 'New Territories', 'tai po': 'New Territories',
            'tsuen wan': 'New Territories', 'tuen mun': 'New Territories',
            'yuen long': 'New Territories',
        }
        result = areas.get(district) or districts.get(district)
        if not result:
            raise HelperError('property_area_required')
        return result
    if fmt == 'count':
        return str(len(value))
    if fmt == 'dmy':
        return date.fromisoformat(str(value)).strftime('%d/%m/%Y')
    if fmt == 'money':
        return f'{Decimal(str(value)):.2f}'
    if fmt in ('hkid_body', 'hkid_checkdigit'):
        compact=re.sub(r'[\s()]','',str(value)).upper()
        return compact[:-1] if fmt=='hkid_body' else compact[-1:]
    if fmt == 'address' or (fmt or '').startswith('address_line_'):
        if isinstance(value,dict):
            value=', '.join(str(value[k]) for k in ('flat','floor','block','building','estate','street','district') if value.get(k))
        if fmt == 'address':
            return str(value)
        lines=textwrap.wrap(' '.join(str(value).split()),width=30,break_on_hyphens=False)
        if len(lines)>5:
            raise HelperError('correspondence_address_too_long')
        i=int(fmt.rsplit('_',1)[1])-1
        return lines[i] if i<len(lines) else ''
    return '' if value is None else str(value)


def money(text):
    if '-' in text or '(' in text or ')' in text:
        raise HelperError('ird_amount_ambiguous')
    values = re.findall(r'\d[\d,]*(?:\.\d{1,2})?', text)
    if len(values) != 1:
        raise HelperError('ird_amount_ambiguous')
    if not re.fullmatch(r'(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?', values[0]):
        raise HelperError('ird_amount_ambiguous')
    return f'{Decimal(values[0].replace(",", "")):.2f}'


def reference(text):
    result = text.strip()
    if not re.fullmatch(r'[A-Za-z0-9-]{4,64}', result) or len(result.replace('-', '')) < 4:
        raise HelperError('ird_reference_ambiguous')
    return result


class BrowserRunner:
    def __init__(self, page, api, payload, profile, creds, directory: Path, *, testing=False, on_review=None):
        validate_profile(profile, testing=testing)
        self.page, self.api, self.payload, self.profile = page, api, payload, profile
        self.creds, self.directory, self.testing = creds, directory, testing
        self.on_review = on_review
        self.submission_started = False
        self.status = 'preparing'

    def trusted(self, target=None):
        if not trusted_portal((target or self.page).url, testing=self.testing):
            raise HelperError('untrusted_portal_origin')

    def locator(self, spec, index=None):
        target = self.page
        if spec.get('frame'):
            frame_element = target.locator(spec['frame']).element_handle()
            target = frame_element.content_frame() if frame_element else None
            if target is None:
                raise HelperError('portal_frame_not_found')
        self.trusted(target)
        return self.locate_within(target, spec, index)

    def locate_within(self, target, spec, index):
        if 'scope' in spec:
            target = self.locate_within(target, spec['scope'], index)
        replace = lambda s: s.replace('{index}', str(index + 1)) if index is not None else s
        if 'role' in spec:
            return target.get_by_role(spec['role'], name=replace(spec['name']), exact=spec.get('exact', True))
        if 'label' in spec:
            return target.get_by_label(replace(spec['label']), exact=spec.get('exact', True))
        if 'css' in spec:
            return target.locator(replace(spec['css']))
        raise HelperError('invalid_portal_locator')

    def step_value(self, step, local):
        path = step.get('path')
        if path in ('$tin', '$password'):
            # The caller resolves the trusted page/frame before using this value.
            value = self.creds[path[1:]]
        elif path:
            fallback = step.get('fallback_path')
            try:
                raw = value_at(self.payload, path, local)
            except KeyError:
                if not fallback:
                    raise
                raw = None
            if not raw and fallback:
                raw = value_at(self.payload, fallback, local)
            value = formatted(raw, step.get('format'))
        else:
            value = str(step.get('value', ''))
        choices = step.get('map')
        if choices:
            if value not in choices:
                raise HelperError('portal_option_not_mapped')
            value = choices[value]
        return value

    def read(self, spec, index=None):
        loc = self.locator(spec, index)
        loc.wait_for(state='visible', timeout=self.profile.get('timeout_ms', 20000))
        if loc.count() != 1:
            raise HelperError('ambiguous_portal_control')
        text = loc.input_value() if spec.get('input') else loc.inner_text()
        if len(text) > 5000:
            raise HelperError('portal_value_too_long')
        if spec.get('pattern'):
            matches = list(re.finditer(spec['pattern'], text))
            if not matches:
                raise HelperError('portal_value_not_found')
            if len(matches) != 1:
                raise HelperError('ambiguous_portal_control')
            text = matches[0].group(1)
        return text.strip()

    def challenge(self):
        spec = self.profile.get('verification_challenge')
        if not spec or self.submission_started:
            return
        loc = self.locator(spec)
        if loc.count() and loc.first.is_visible():
            self.api.event('verification_required')
            self.status = 'verification_required'
            loc.first.wait_for(state='hidden', timeout=10*60*1000)
            self.api.event('preparing')
            self.status = 'preparing'

    def steps(self, steps, local=None, index=None):
        for step in steps:
            if step.get('when') and value_at(self.payload, step['when']['path'], local) != step['when']['equals']:
                continue
            self.challenge()
            action = step['action']
            if action == 'goto':
                self.page.goto(step['url'], wait_until='domcontentloaded')
                self.trusted()
                continue
            if action == 'repeat':
                for i, tenant in enumerate(self.payload['tenants']):
                    self.steps(step['steps'], {'tenant': tenant, 'index': i + 1}, i)
                continue
            if self.submission_started:
                self.page.evaluate('window.__tenafyApproved = true')
            loc = self.locator(step['locator'], index)
            loc.wait_for(state='visible')
            if loc.count() != 1:
                raise HelperError('ambiguous_portal_control')
            if action == 'radio':
                name = self.step_value(step, local)
                loc = loc.get_by_role('radio', name=name, exact=True)
                loc.wait_for(state='visible')
                if loc.count() != 1:
                    raise HelperError('ambiguous_portal_control')
                loc.check()
                continue
            if action == 'wait':
                continue
            if action == 'click':
                loc.click()
            elif action in ('fill', 'select'):
                v = self.step_value(step, local)
                if action == 'fill':
                    loc.fill(v)
                else:
                    loc.select_option(value=v)
            elif action == 'check':
                loc.set_checked(bool(step.get('checked', True)))
            elif action == 'upload_xml':
                xml = self.api.xml()
                file = self.directory / 'ird-tenancy.xml'
                file.write_bytes(xml)
                loc.set_input_files(str(file))
            else:
                raise HelperError('invalid_portal_action')

    def verify_review(self):
        normalize = lambda v: re.sub(r'\s+', ' ', v).strip().casefold()
        for check in self.profile['review_checks']:
            path = check['path']
            pairs = [(path, None)]
            if path.startswith('tenants.*.'):
                pairs = [(path.replace('*', str(i)), i) for i in range(len(self.payload['tenants']))]
            for concrete, i in pairs:
                expected = normalize(formatted(value_at(self.payload, concrete), check.get('format')))
                if check.get('map'):
                    expected = normalize(check['map'][expected])
                if 'parts' in check:
                    text = check.get('separator', ' ').join(self.read(part, i) for part in check['parts'])
                else:
                    text = self.read(check['locator'], i)
                observed = normalize(money(text) if check.get('observed_format') == 'money' else text)
                if not expected or (expected not in observed if check.get('contains') else expected != observed):
                    raise HelperError('portal_review_does_not_match_contract')

    def inspect_review(self):
        self.verify_review()
        return money(self.read(self.profile['amount_due']))

    def install_guard(self):
        selectors = self.profile['irreversible_selectors']
        self.page.evaluate('(selectors)=>selectors.forEach(s=>document.querySelector(s))', selectors)
        # The map is calibrated to the real portal before verified=true. Blocking
        # capture listeners prevent accidental filing while preparing/reviewing.
        script = """(() => {
          if (!(location.protocol === 'https:' && (location.hostname === 'etax.ird.gov.hk' || location.hostname.endsWith('.etax.ird.gov.hk'))) && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') return;
          window.__tenafyApproved = false;
          const selectors = SELECTORS;
          function blocked(e) {
            if (!window.__tenafyApproved && selectors.some(s => e.target.closest(s))) {
              e.preventDefault(); e.stopImmediatePropagation();
            }
          }
          document.addEventListener('click', blocked, true);
          document.addEventListener('submit', blocked, true);
        })();""".replace('SELECTORS', json.dumps(selectors))
        self.page.add_init_script(script)
        self.page.evaluate(script)

    def await_staff_review(self, amount):
        self.page.evaluate("""({payload, amount}) => {
          const box = document.createElement('section'); box.id = 'tenafy-review-gate';
          Object.assign(box.style, {position:'fixed',bottom:'12px',right:'12px',zIndex:'2147483647',
            background:'white',color:'#111',border:'3px solid #1677ff',padding:'16px',width:'390px',
            font:'14px system-ui',boxShadow:'0 3px 15px #888',maxHeight:'50vh',overflow:'auto'});
          const title=document.createElement('strong'); title.textContent='Tenafy — review before submission';box.append(title);
          const text=document.createElement('p');
          text.textContent=`${payload.lease_no || payload.lease_id} · ${payload.landlord.english_name} → ${payload.tenants.map(t=>t.english_name).join(', ')}\n${payload.term.start} to ${payload.term.end}\nIRD amount: HK$${amount}`;
          text.style.whiteSpace='pre-wrap';box.append(text);
          const note=document.createElement('p');note.textContent='Check the complete IRD review and declaration. Clicking below authorises signing/submission of this application and opens payment. Complete payment on the IRD/bank screens.';box.append(note);
          const button=document.createElement('button');button.id='tenafy-approve';
          button.textContent='Reviewed — proceed to payment';
          button.addEventListener('click',e=>{if(e.isTrusted){button.disabled=true;window.__tenafyStaffClicked=true;}});
          box.append(button);document.body.append(box);
        }""", {'payload': self.payload, 'amount': amount})
        if self.on_review:
            self.on_review(self)
        self.page.wait_for_function('window.__tenafyStaffClicked === true', timeout=30*60*1000)
        self.page.locator('#tenafy-review-gate').evaluate('(e)=>e.remove()')

    def record_instrument_reference(self):
        instrument = reference(self.read(self.profile['instrument_reference']))
        self.api.event('payment_pending', instrument_reference=instrument)
        self.status = 'payment_pending'
        return instrument

    def retrieve_certificate(self, amount):
        reference_on_certificate_page = self.profile.get('instrument_reference_stage') == 'certificate'
        if not reference_on_certificate_page:
            instrument = self.record_instrument_reference()
            self.page.evaluate('window.__tenafyApproved = true')

        # Staff operate the payment screens. If the instrument reference is only
        # on the acknowledgement, keep the submission pending until it appears.
        # The payment provider's transaction reference is a different identifier.
        timeout = self.profile.get('payment_wait_ms', 30*60*1000)
        deadline = monotonic() + timeout / 1000
        self.page.wait_for_url(lambda url: trusted_portal(url, testing=self.testing), timeout=timeout)
        download_control = self.locator(self.profile['certificate_download'])
        download_control.wait_for(state='visible', timeout=max(1, int((deadline - monotonic()) * 1000)))
        self.trusted()

        if self.profile.get('amount_paid') and money(self.read(self.profile['amount_paid'])) != amount:
            raise HelperError('ird_paid_amount_does_not_match_review')
        if reference_on_certificate_page:
            instrument = self.record_instrument_reference()
        number = reference(self.read(self.profile['certificate_number']))
        with self.page.expect_download(timeout=60000) as download_info:
            download_control.click()
        file = self.directory / 'certificate.pdf'
        download_info.value.save_as(str(file))
        if file.stat().st_size > 8*1024*1024:
            raise HelperError('certificate_too_large')
        certificate = file.read_bytes()
        if not certificate.startswith(b'%PDF-'):
            raise HelperError('invalid_certificate_file')
        self.api.certificate(certificate, reference=instrument, number=number, amount=amount)
        self.status = 'stamped'

    def run(self):
        try:
            self.page.set_default_timeout(self.profile.get('timeout_ms', 20000))
            self.page.goto(self.profile['start_url'], wait_until='domcontentloaded')
            self.trusted()
            self.install_guard()
            self.steps(self.profile['prepare_steps'])
            amount = self.inspect_review()
            self.api.event('review_ready', amount_due=amount)
            self.status = 'review_ready'
            self.await_staff_review(amount)
            if self.inspect_review() != amount:
                raise HelperError('ird_amount_changed_after_review')
            # Record uncertainty BEFORE any irreversible browser action. A network
            # failure here must never cause an automatic fresh filing or payment.
            self.api.event('submission_pending')
            self.submission_started = True
            self.status = 'submission_pending'
            self.page.evaluate('window.__tenafyApproved = true')
            # Navigation reloads the guard. The approved submission steps may
            # navigate; re-authorise only after the explicit staff gate above.
            self.steps(self.profile['submit_steps'])
            self.retrieve_certificate(amount)
        except Exception:
            status = 'uncertain' if self.submission_started else 'failed'
            try:
                self.api.event(status, error_code='portal_interrupted' if self.submission_started else 'portal_preparation_failed')
            except Exception:
                pass  # Never replace a failed/uncertain mutation with a replay.
            raise HelperError('check_existing_ird_application' if self.submission_started else 'portal_preparation_failed') from None
