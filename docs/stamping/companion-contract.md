# Tenafy and Windows stamping integration

The workstation integration is staged locally on `feat/stamping-helper-integration` in [Tenafy](https://github.com/Levria1/tenafy-rebuild). The companion source is staged on `fix/tenafy-stamping-job-contract` in the [private helper repository](https://github.com/Levria1/Tenafy-Stamp-Duty-Helper). On 2 December 2026 the live Tenafy checkout was `1daf474`. It did not contain the workstation route or migration file. A read-only schema check also found neither workstation table in the paired organisation. The legacy public stamping lookup remains separate from the staff workstation endpoints. The Windows mapper still has `verified: false`.

## Walkthrough and API

1. In Leasing's signing tracker or the lease's signed-document list, open **Prepare stamping** on the specific signed document, including an extension when that is the instrument being stamped. `GET /api/stamping/requests/:id` returns the source-derived `payload`, the existing `job`, its `reviewed_payload` if any, and `source_changed`. **Review signed PDF** opens the staff-authenticated document endpoint.
2. Compare the form with the signed PDF. Correct unclear fields and confirm. **Prepare on Windows PC** calls `POST /api/stamping/requests/:id/launch` with `{ "confirmed_signed_details": true, "payload": { ...reviewed fields... } }`. The server validates the fields, binds the job to both the signed request and PDF file, records the reviewed snapshot, and returns `{ job, launch_uri }`. The custom URI contains a five-minute, one-use ticket scoped to the organisation and job.
3. The installed Windows handler checks the workstation pairing and mapper before claiming. `POST /api/stamping/companion/claim` accepts `{ "ticket": "<one-use-ticket>" }` and returns `{ job, payload, session_token }` inside the Tenafy `{ code, data }` envelope. The claim freezes the reviewed payload for the attempt and changes its status to `preparing`. The helper uses `Authorization: Bearer <session-token>` for subsequent companion routes. The session lasts four hours. The capability key is separate from staff login signing.
4. `POST /api/stamping/companion/events` takes `status` and, where applicable, `amount_due`, `instrument_reference`, or a short `error_code`. The helper records `review_ready` with IRD's assessed amount, checks the portal review again on staff approval, records `submission_pending`, then runs the verified submission steps. Staff complete payment in the IRD or bank UI. `payment_pending` uses the IRD **instrument** reference. Keep any payment-provider transaction reference separate. `GET /api/stamping/companion/xml` is an optional XML export for the same reviewed snapshot.
5. `POST /api/stamping/companion/certificate` accepts multipart `certificate` (PDF, up to 8 MB), `instrument_reference`, `certificate_number` and `amount_paid`. Tenafy validates the identifying references in the certificate, compares the paid amount supplied with the recorded assessment, and links the private PDF to the job. Staff can view it in **Stamping details**.

## Reviewed claim payload

This is synthetic fixture data. IDs are strings for first-party record identifiers. The job and its capability are separate from this payload. Dates use `YYYY-MM-DD`. Rent and assessment travel as decimal amounts, with the reviewed rent normalized to a string. Null or blank draft fields flagged below require staff review before launch.

```json
{
  "request_id": "500",
  "lease_id": "400",
  "lease_no": "FIXTURE",
  "signature_method": "esign",
  "signed_on": "2026-11-18",
  "stamping_required": true,
  "not_required_reason": null,
  "duplicates": 0,
  "applicant_capacity": "landlord",
  "payment_method": "online",
  "term": {
    "start": "2026-12-01",
    "end": "2027-11-30",
    "months": 12,
    "exceeds_one_year": false,
    "period_recorded": true
  },
  "rent": {
    "field": "total",
    "amount": 228000
  },
  "address": {
    "flat": "A",
    "floor": "5",
    "block": null,
    "building": null,
    "estate": null,
    "street": "15 Example Street",
    "district": "Wan Chai",
    "unit_name": "5A",
    "street_address": "15 Example Street",
    "confident": true,
    "area_code": "H"
  },
  "tenants": [
    {
      "english_name": "Sample Occupant",
      "id_type": "passport",
      "id_no": "XT000012",
      "correspondence_address": "88 Example Street"
    }
  ],
  "landlord": {
    "english_name": "Sample Properties Limited",
    "br_no": "12345678",
    "source": "signed_template",
    "correspondence_address": "77 Sample Road"
  },
  "duty_estimate": null,
  "signed_pdf_url": "/api/stamping/requests/500/document",
  "warnings": [],
  "applicant_name": "Sample Properties Limited"
}
```

| Payload field | Source and validation |
| --- | --- |
| `request_id`, `lease_id`, `lease_no`, `signature_method`, `signed_pdf_url` | From `signature_request` and `leasing`. The request must be signed, the lease must be active in the sense of having no deletion marker, and the signed PDF's file row must belong to the same organisation. The URL is for staff viewing. The Windows helper gets the reviewed payload through its session. |
| `signed_on` | Prefilled from `signature_request.completed_at` in the organisation's time zone. The staff-reviewed execution date on the instrument is authoritative, especially for paper or delayed upload. |
| `term.start`, `term.end` | The signed request's term and stamped end take precedence over current lease dates. Staff can correct against the PDF. `months` is null for a non-whole-month term. `exceeds_one_year` is recalculated. |
| `rent.field`, `rent.amount` | Source data comes from lease price, amount, invoicing, credits and revisions. Enums are `monthly` and `total`. Terms up to one year require `total`. Known credits or in-term rent changes leave a blank full-term amount for staff to enter. IRD also calls for the full-term rent on varied or rent-free agreements. [IRD tenancy FAQ](https://www.ird.gov.hk/eng/faq/estamp_ta.htm) |
| `address.flat`, `floor`, `block`, `building`, `estate`, `street`, `district`, `area_code` | Unit name and property street/district seed the form. Structured parts can be blank where inapplicable, and parsing warnings call for manual review. Street, district and area are required. `area_code` uses `H` Hong Kong, `K` Kowloon, and `N` New Territories. Known districts seed the choice. Staff select the area when a district is missing or ambiguous. Helper 0.1.3 prefers this field and retains compatibility with the older area alias. |
| `landlord.english_name`, `br_no`, `correspondence_address` | Prefer the exact version of the signed document's template or revision. Name falls back to the unit account or property landlord. BR has no separate canonical column in this flow. When the document has no recorded template, agreeing property templates can seed the name and BR. An unavailable recorded version requires manual review of the PDF. Eight BR digits are required. A clearly labelled single-block **Landlord’s Registered Address** is copied into the optional `correspondence_address` field. Staff can correct it in the job. |
| `tenants[]` | Tenant parties from this signing request take precedence over the current lease roster. Linked tenant records supply ID details within the same organisation. Personal-name defaults use the signed or requested signer name. A document without linked signers uses the current roster with a warning. Staff can correct the parties against the PDF. One to four are allowed. |
| `tenants[].id_type`, `id_no`, `correspondence_address` | Tenafy tenant records accept `hkid`, `passport`, `other`, or blank. Workstation enums are `hkid`, `passport`, `business_registration`. HKID is checksum-validated, passport is 3–30 letters/digits with optional hyphens, and BR is eight digits after removing spaces/hyphens. An eight-digit corporate `other` value can seed BR with a warning. Other cases need explicit review. Passport correspondence address is required in the reviewed job. There is no structured passport correspondence address in the tenant source used here. Staff supply it during review. |
| `applicant_name`, `applicant_capacity`, `duplicates`, `payment_method` | Applicant defaults to the landlord name and must be checked by staff. The current Windows mapping allows `landlord`, zero signed duplicates, and `online` payment. A document signed in duplicate needs separate handling because IRD issues more than one certificate. [IRD tenancy FAQ](https://www.ird.gov.hk/eng/faq/estamp_ta.htm) |
| `warnings`, `stamping_required`, `not_required_reason`, `duty_estimate`, `address.confident`, and other source metadata | Descriptive hints for review. `duty_estimate` is cleared when preparing a job. The assessed amount reported by IRD is used for review and recovery. |

The official XML guide describes correspondence-address fields for passport and other-company-number cases. That does not confirm that a Hong Kong BR landlord's registered address is required in the single-application web flow. The current mapper has no landlord-address input binding. Keep the signed address in the reviewed payload and verify the live form before mapping it. [IRD upload specifications, tenancy parties](https://www.ird.gov.hk/eng/pdf/upload_userguide.pdf#page=68)

## Duplicates and recovery

The database uses unique organisation/request and organisation/signed-file keys, plus unique instrument and certificate numbers within the organisation. It cannot detect a filing made directly in IRD without a reference or certificate recorded in Tenafy. Claim and status writes use row locks. Tenafy rechecks the source fingerprint at claim and before `submission_pending`. A change in the signed file, term, landlord or tenant source stops submission.

Only `ready` or explicitly `failed` preparation can be reissued. The server and helper record `submission_pending` before signing. An interruption at or after that point requires checking the existing IRD application and payment history. **Mark for verification** revokes the session and keeps the job blocked. When a certificate is available, staff can confirm it against the signed PDF and attach it in the existing job. The assessed amount and certificate identifiers must match. There is no automatic relaunch from `uncertain`, `payment_pending`, or `stamped`.

## Remaining acceptance

- Check the actual portal controls for names, IDs, passport address, review values, final submission, instrument reference, paid amount, and certificate number/download. Keep the mapper unverified until an attended test supports each binding. The helper currently uses the reviewed amount as a fallback if the mapper provides no independent paid-amount selector. Verify the payment and certificate acknowledgement before relying on automated completion.
- Verify a staging round trip from the paired Windows workstation with the new server routes and migration, including a normal signed agreement, an extension and a recovery case. Test with synthetic data before any approved live filing.
