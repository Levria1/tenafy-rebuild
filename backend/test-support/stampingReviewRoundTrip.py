"""Join the actual review-only companion to the loopback Tenafy test server."""
import copy
import json
import sys
import urllib.request
from pathlib import Path
from urllib.parse import urlparse


def main():
    helper_dir, origin = sys.argv[1:]
    assert urlparse(origin).hostname == '127.0.0.1'
    sys.path.insert(0, str(Path(helper_dir).resolve()))
    from playwright.sync_api import sync_playwright
    from tenafy_stamp.api import Api
    from tenafy_stamp.browser import DETAILS, REVIEW, run_job
    from test_browser_review import COUNTS, MAPPER, PARTIES, PAYLOAD, URL, counts, details, parties, review

    def staff(route, body=None):
        request = urllib.request.Request(
            origin + '/api/stamping' + route,
            data=None if body is None else json.dumps(body).encode(),
            headers={'X-Staff-Org': '1', 'Content-Type': 'application/json'},
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.load(response)['data']

    source = staff('/requests/504')
    assert source['payload']['signed_pdf_url'] == '/api/stamping/requests/504/document'
    edits = copy.deepcopy(PAYLOAD)
    edits.pop('request_id')
    edits['term'].pop('exceeds_one_year')
    api = Api(origin, testing=True)
    workstation = 'a' * 64  # Synthetic credential for the loopback integration fixture.
    assert api.poll(workstation) is None
    launch = staff('/requests/504/launch', {'confirmed_signed_details': True, 'payload': edits, 'remote': True})
    assert str(launch['job']['signed_file_id']) == '904'
    assert launch['job']['remote_queued'] and launch['launch_uri'] is None
    queued = api.poll(workstation)
    assert queued['id'] == str(launch['job']['id']) and queued['org_id'] == '1'

    pages = {
        '/': '<a target="_blank" href="' + DETAILS + '">Enter tenancy details</a>',
        DETAILS: details(), COUNTS: counts(), PARTIES: parties(), REVIEW: review(),
    }

    def serve_fixture(route):
        request = route.request.url
        if request.startswith(URL + '/') and request[len(URL):] in pages:
            route.fulfill(content_type='text/html', body=pages[request[len(URL):]])
        else:
            route.abort()

    profile = json.loads(MAPPER.read_text())
    profile.update(start_url=URL + '/', timeout_ms=1000, navigation_wait_ms=2000)
    with sync_playwright() as playwright:
        with playwright.chromium.launch(headless=True) as browser:
            context = browser.new_context()
            context.route('**/*', serve_fixture)
            page = run_job(
                context, api, queued,
                '1', profile, testing=True, on_open=lambda entry: entry.get_by_role('link').click(),
                workstation=workstation,
            )
            assert page.url == URL + REVIEW and not page.is_closed()
            assert not page.evaluate('Boolean(window.submitted)')
            job = staff('/jobs/' + str(launch['job']['id']))
            assert job['status'] == 'review_ready' and job['amount_due'] == '900.00'
    print('Stopped at Sign & Submit')


if __name__ == '__main__':
    main()
