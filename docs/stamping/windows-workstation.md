# Attended Windows eTAX stamping

Implementation status, 18 November 2026: built on `feat/etax-stamping-workstation`;
not deployed. The browser adapter is tested against a synthetic local portal.
`workstation/portal.example.json` deliberately has `verified: false` and placeholder
selectors. Real ITP selectors, Windows integration and IRD acceptance have **not**
been verified. This is not ready for a live filing until the walkthrough below.

## Staff flow

1. Open a signed document in Lease → Documents or Signing & Stamp Tracking.
   Choose **Prepare stamping**. Compare the populated legal details with the signed
   PDF; correct missing execution date, parties, IDs, address or rent basis.
   This is a document snapshot, not an edit to the tenant or lease records.
2. Choose **Prepare on Windows PC**. The paired helper opens Chrome and automatically
   logs into ITP using the credentials saved on that Windows account, navigates the
   configured Single Application screens and fills the application.
3. Review the complete IRD review/declaration and the assessed amount. The helper
   compares the mapped review values with the snapshot, then waits for a real staff
   click on **Reviewed — proceed to payment**. That click authorises signing and
   submission. It is the boundary before an irreversible filing.
4. Staff complete payment on the official IRD/bank screens. The helper does not
   store bank credentials or click the bank charge button. Staff handle any OTP,
   CAPTCHA or other verification themselves.
5. When IRD offers the stamp certificate, the helper downloads and attaches it to
   the signed document. Tenafy changes the state to **Stamped** only after checking
   the PDF for the recorded IRD reference and certificate number and matching the
   reported paid amount with the assessed amount. This is a consistency check, not
   cryptographic verification of IRD issuance or an independent bank reconciliation.

Each signed signature request, including a signed extension, has its own job. This
flow does not inherit the older public queue's operator policy of hiding contracts
under one month. It does not automatically invoice tenants or send them messages.
Non-standard agreements (multiple landlords, premiums or other terms not represented
by the supported fields) need the ordinary staff IRD process; do not approximate
them using a different rent value. Rent-free/variable schedules must use their
correct full-term total, not an unqualified monthly rate.

## Server preparation (separate release approval)

Review the code and run the tests before release. Apply
`backend/migrations-org/087_stamping_workstation.sql` to each organisation database
through the existing migration procedure only after approval. It creates two
tables and was tested twice on disposable MySQL. It does not modify lease rows.
Keep the normal organisation backup and rollback procedure. Do not drop job/event
tables after a filing: they prevent duplicate applications and preserve the IRD
references. Disabling the helper does not cancel any IRD application.

The normal API must be served over HTTPS. The existing `JWT_SECRET` must be a
configured secret of at least 32 characters; no new tax password or API key belongs
in server configuration. Existing lease read/edit permissions protect the staff
endpoints. Preparing a job requires lease edit permission. Stamping metadata and
document previews use the existing lease read permissions.

Launch tickets expire after five minutes and are usable once; preparing a newer
ticket invalidates the earlier one. A helper session lasts four hours and can act
only on that organisation/job. Its HMAC key is derived separately from staff login
tokens. Tokens are stored as hashes in the job table; they must not be logged or
shared in chat. A native launch URL contains only that ticket, no legal details,
credentials or configurable server destination.

## Windows installation

Use the dedicated Windows PC, a supported Windows installation (Windows 11 is the
recommended target), installed Google Chrome and Python 3.11+ with the `py` launcher.
Sign into the Windows account staff will actually use. Install as that user, not
as Administrator or a background service.

Copy the `workstation` folder from the reviewed release to the PC. In PowerShell:

```powershell
.\Install.ps1 -Server 'https://YOUR-TENAFY-HOST' -OrgId 'YOUR-ORGANISATION-ID'
```

Use the exact HTTPS origin and the organisation ID supplied by the Tenafy admin.
Do not put a TIN or password in these arguments. Setup prompts for both with hidden
input, stores them in the Windows Credential Manager and pairs the native URL
handler with this Tenafy organisation. Re-running setup updates the saved login;
it retains an existing calibrated portal profile.

Files live under `%LOCALAPPDATA%\TenafyStamp`: configuration, the local portal map,
a dedicated browser profile and temporary document files. Setup restricts that
directory's Windows ACL. The browser profile may retain government login cookies;
protect the Windows account and disk accordingly. Credentials are retrieved only
from the native Windows vault; a plaintext keyring fallback is refused. Tenafy
never receives them. Browsers may ask the user to allow opening the registered
helper the first time.

## Required portal walkthrough before use

Do this with an authorised operator, using their actual ITP layout. Do not share
credentials or record screenshots containing them. No live filing/payment is
authorised by the development task.

1. Navigate through login, Other Services, Stamp Duty, tenancy Single Application,
   data entry and review. Record accessible labels/CSS selectors locally in
   `%LOCALAPPDATA%\TenafyStamp\portal.json`. The supplied example describes the
   intended steps but is not a verified selector map.
2. Map the actual tenant ID controls (HKID may split its body/check digit), every
   joint party, rent basis, applicant/declarant identity and any required declaration
   or typed signature. The adapter supports frames, repeated tenants, conditional
   steps, value maps, HKID splitting and five correspondence address lines. If the
   site needs another operation or opens a new window, extend/test the adapter;
   do not bypass validation or guess at a selector.
3. Map the review values for dates, duplicates, full unit address, rent/basis,
   landlord name/BR, all tenant names/ID types/numbers and applicant name/capacity.
   Review checks use exact normalised text; a local `map` can translate an enum to
   the portal's displayed wording. ID masking or a layout without those fields
   requires a reviewed adapter change, not weakening the checks silently.
4. Identify **every** final filing control and its form in
   `irreversible_selectors`. Put all declaration/signing/submission steps after
   the review gate in `submit_steps`. There must be no auto-submission in
   `prepare_steps`. Identify the amount due, instrument reference, certificate
   number and certificate download, and verify OTP/challenge behaviour.
5. Replace every `REPLACE_` placeholder. Only after this attended mapping review,
   mark the local profile verified and run:

   ```powershell
   & "$env:LOCALAPPDATA\TenafyStamp\venv\Scripts\python.exe" -m tenafy_stamp.cli check
   ```

   This validates configuration/vault availability, not successful live filing.
   Complete an end-to-end acceptance with one real contract **only with the
   owner's separate filing/payment authorisation**. Confirm the right instrument,
   amount, certificate and Tenafy attachment. Windows vault/ACL/URL registration
   also require testing on the actual PC; Linux browser tests do not cover these.

The browser trusts only HTTPS `etax.ird.gov.hk` and its subdomains for automated
actions/credential entry. If ITP redirects to another genuine government origin,
stop and review that origin before changing the allowlist. Bank pages remain
staff-operated. The declarative profile supports no arbitrary Python/JavaScript.

## Interrupted jobs and certificates

Never start a fresh filing because a helper window or network request timed out.
The server records `submission_pending` before the helper signs/submits. From
that point a failure remains pending/uncertain and cannot be relaunched as a new
application. Mutations and browser filing/payment actions are never automatically
retried. Repeated observations or the identical certificate can be accepted
idempotently without generating another application or file.

If a window is still open, inspect its existing IRD application. For reconciliation,
close the helper, use **Verify existing application** in Tenafy to revoke its
session, then attach that application's IRD certificate PDF, instrument reference,
certificate number and paid amount. An unknown reference can be supplied by staff
in the uncertain state; it must occur in the certificate. The amount must equal
the previously reviewed IRD assessment. Partial receipts and arbitrary PDFs do not
mark the document stamped. If the amount changed, no assessment was recorded, or
staff establish that no application exists, escalate for an audited correction;
there is deliberately no one-click reset that risks a duplicate payment.

Certificates are newly stored private, organisation-scoped files. Signed document
previews use authenticated blob requests; no staff bearer token is placed in a PDF
URL. Job events contain status/actor IDs, not portal/customer text. Temporary helper
files are cleaned on normal exit; hard power loss may leave them inside the
restricted local directory. Protect and clean those through the PC's normal
retention procedure.

## XML alternative and verification

**Export IRD XML** creates one instrument in IRD's published tenancy upload format.
It requires an explicit H/K/N area, validates field lengths/English fields and
escapes XML; it never invokes the old spreadsheet macros. It does not lodge or pay
anything. Follow IRD's current eligibility rules, including any late-application
restrictions, before choosing its bulk-upload screen. Default automation uses
Single Application, not bulk filing.

The checked-in public DTD is a test fixture. Its repeated optional landlord/tenant
production is non-deterministic for libxml. The test expands only that production
to an equivalent nested 0–4 grammar; names, order and cardinality stay the same.
Passing this test is structural validation, not IRD portal acceptance.

Useful official references:

- [IRD tenancy XML specification/downloads](https://www.ird.gov.hk/eng/tax/bulkta.htm)
- [IRD electronic stamping and payment](https://www.ird.gov.hk/eng/tax/e_stamp.htm)
- [Individual Tax Portal](https://www.ird.gov.hk/eng/tax/itp.htm)
- [Tenancy stamping FAQ](https://www.ird.gov.hk/eng/faq/sta.htm)
- [Playwright Python installation](https://playwright.dev/python/docs/intro)

Developer checks (synthetic data only):

```bash
cd backend
node --test test/stampingWorkflow.test.js test/stampingPayload.test.js test/publicStamping.test.js test/stampEndDate.test.js
# Integration needs a disposable /tmp/tenafy-stamp-*/mysql.sock, never a live DB:
STAMP_TEST_SOCKET=/tmp/tenafy-stamp-local/mysql.sock node --test test/stampingStore.test.js
cd ../workstation
python -m pip install '.[test]'
python -m playwright install chromium --only-shell
python -m unittest discover -s tests -v
```

The integration test creates/drops its own scratch database, runs migration 087
twice and checks real concurrent claims, org/permission boundaries, state changes
and private certificate recovery. Browser tests use a local fake government
workflow, never an IRD account or bank. The schema fixture is public, and all
names/IDs/credentials in tests are synthetic.
