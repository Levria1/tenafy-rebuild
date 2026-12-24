# Tenafy and Windows stamping integration

The review-only Tenafy integration is on `feat/stamping-helper-integration`. The installed companion belongs in the [private helper repository](https://github.com/Levria1/Tenafy-Stamp-Duty-Helper). The legacy public stamping lookup uses separate endpoints. The supplied portal mapper still has `verified: false` pending attended acceptance.

## Walkthrough and API

1. In Leasing's signing tracker or the lease's signed-document list, open **Prepare stamping** on the specific signed document, including an extension when that is the instrument being stamped. `GET /api/stamping/requests/:id` returns the source-derived `payload`, the existing `job`, its `reviewed_payload` if any, and `source_changed`. **Review signed PDF** opens the staff-authenticated document endpoint.
2. Compare the form with the signed PDF. Correct unclear fields and confirm. **Save draft on this Windows PC** calls `POST /api/stamping/requests/:id/launch` with `{ "confirmed_signed_details": true, "payload": { ...reviewed fields... } }`. The server validates the fields, binds the job to both the signed request and PDF file, records the reviewed snapshot, and returns `{ job, launch_uri }`. The custom URI contains a five-minute, one-use ticket scoped to the organisation and job.
3. The installed Windows handler checks the workstation pairing and mapper before claiming. `POST /api/stamping/companion/claim` accepts `{ "ticket": "<one-use-ticket>" }` and returns `{ job, payload, session_token, action: "save_draft" }` inside the Tenafy `{ code, data }` envelope. The claim freezes the reviewed payload for the attempt and changes its status to `preparing`. The helper uses `Authorization: Bearer <session-token>` for subsequent companion routes. The session lasts four hours. The capability key is separate from staff login signing.
4. `POST /api/stamping/companion/events` records preparation and verification states. The helper sends `draft_saving` with the assessed amount before using **Save and Quit**, then sends `draft_saved` after eTAX confirms the save. If the save cannot be confirmed, staff check **Retrieve Records** before retrying. Older helpers still send `review_ready` and leave the review page open. Staff complete filing and payment in eTAX. `GET /api/stamping/companion/xml` can export the reviewed snapshot.
5. Staff use `POST /api/stamping/jobs/:id/certificate` to attach the certificate PDF after completing payment manually. This records the IRD instrument reference, certificate number and paid amount. Tenafy verifies both identifiers in the PDF and compares the paid amount with the assessment. The companion certificate endpoint refuses uploads in review-only mode.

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
    "end": "2028-11-30",
    "months": 24,
    "exceeds_one_year": true,
    "period_recorded": true
  },
  "rent": {
    "field": "monthly",
    "amount": 19000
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
| `address.flat`, `floor`, `block`, `building`, `estate`, `street`, `district`, `area_code` | Unit name and property street/district seed the form. Structured parts can be blank where inapplicable, and parsing warnings call for manual review. Street, district and area are required. `area_code` uses `H` Hong Kong, `K` Kowloon, and `N` New Territories. Known districts seed the choice. Staff select the area when a district is missing or ambiguous. The review-only helper prefers this field and retains compatibility with the older area alias. |
| `landlord.english_name`, `br_no`, `correspondence_address` | Prefer the exact version of the signed document's template or revision. Name falls back to the unit account or property landlord. BR has no separate canonical column in this flow. When the document has no recorded template, agreeing property templates can seed the name and BR. An unavailable recorded version requires manual review of the PDF. Eight BR digits are required. A clearly labelled single-block **Landlord’s Registered Address** is copied into the optional `correspondence_address` field. Staff can correct it in the job. |
| `tenants[]` | Tenant parties from this signing request take precedence over the current lease roster. Linked tenant records supply ID details within the same organisation. Personal-name defaults use the signed or requested signer name. A document without linked signers uses the current roster with a warning. Staff can correct the parties against the PDF. One to four are allowed. |
| `tenants[].id_type`, `id_no`, `correspondence_address` | Tenafy tenant records accept `hkid`, `passport`, `other`, or blank. Workstation enums are `hkid`, `passport`, `business_registration`. HKID is checksum-validated, passport is 3–30 letters/digits with optional hyphens, and BR is eight digits after removing spaces/hyphens. An eight-digit corporate `other` value can seed BR with a warning. Other cases need explicit review. Passport correspondence address is required in the reviewed job. There is no structured passport correspondence address in the tenant source used here. Staff supply it during review. |
| `applicant_name`, `applicant_capacity`, `duplicates`, `payment_method` | Applicant defaults to the landlord name and must be checked by staff. The current Windows mapping allows `landlord`, zero signed duplicates, and unadjusted monthly rent for terms over one year. A document signed in duplicate needs separate handling because IRD issues more than one certificate. [IRD tenancy FAQ](https://www.ird.gov.hk/eng/faq/estamp_ta.htm) |
| `warnings`, `stamping_required`, `not_required_reason`, `duty_estimate`, `address.confident`, and other source metadata | Descriptive hints for review. `duty_estimate` is cleared when preparing a job. The assessed amount reported by IRD is used for review and recovery. |

The official XML guide describes correspondence-address fields for passport and other-company-number cases. That does not confirm that a Hong Kong BR landlord's registered address is required in the single-application web flow. The current mapper has no landlord-address input binding. Keep the signed address in the reviewed payload and verify the live form before mapping it. [IRD upload specifications, tenancy parties](https://www.ird.gov.hk/eng/pdf/upload_userguide.pdf#page=68)

## Duplicates and recovery

The database uses unique organisation/request and organisation/signed-file keys, plus unique instrument and certificate numbers within the organisation. It cannot detect a filing made directly in IRD without a reference or certificate recorded in Tenafy. Claim and status writes use row locks. Tenafy rechecks the source fingerprint at claim and before `submission_pending`. A change in the signed file, term, landlord or tenant source stops submission.

Only `ready` or explicitly `failed` preparation can be reissued. Tenafy rechecks the signed source at claim and at `review_ready`. If filing may already have occurred, **Verify existing application** revokes the companion session and blocks relaunch. Staff can attach the certificate from the existing application after confirming it against the signed PDF.

## Staging verification

The focused suite applies migration 087 twice to a disposable organisation database. With `STAMP_HELPER_PYTHON` and `STAMP_HELPER_DIR` set alongside `STAMP_TEST_SOCKET`, it runs the current companion against the loopback Tenafy API and a fixture portal in Chromium. The test reads the stored assessment and event, and verifies the browser saves the draft and Tenafy records confirmation without submitting.

A native launch from a paired Windows workstation against a hosted staging organisation still needs verification. Keep the supplied mapper unverified until its live review bindings pass attended acceptance.
