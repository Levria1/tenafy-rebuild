# Local stamping validation — 18 November 2026

Branch: `feat/etax-stamping-workstation`, based on main `f0667a6`.
No live database, IRD account, payment or tenant messaging used.

| Check | Result |
| --- | --- |
| Focused backend stamping suite | 37 passed, 0 failed |
| Disposable MySQL integration | 1 passed; migration 087 executed twice |
| Python companion suite | 7 passed, including 3 real Chromium tests against a local fixture portal |
| Full backend suite | 1,945 tests: 1,940 passed, 4 failed, 1 skipped (optional MySQL test, run separately above) |
| Unchanged main comparison | All 4 failures reproduced in `renewalAsk.test.js` / `rentPeriodNote.test.js` |
| Next production build | Passed; 93 static pages generated |
| Explicit Next ESLint: new component, tracker and API | 0 errors, 0 warnings |
| Explicit Next ESLint: lease detail | Existing apostrophe error and 2 existing hook warnings; new stamping insertion adds none |
| Python package build/install + CLI help | Passed in isolated Linux test environment |

The four existing backend failures are:

- a tenant already mid-conversation is not asked about a second lease;
- an unwritten ask spends no slot;
- a tenant with no phone and no email is not asked at all;
- scheduler insert passes a rent period note.

The MySQL test exercises real transactions, concurrent launches/claims, token
revocation, organisation isolation, edit permission, changed source data,
assessment/reference conflicts, certificate PDF rejection, private file storage,
idempotent attachment and staff reconciliation. The scratch server is stopped
after testing and its generated database is dropped.

Browser tests prove that automatic login/fill reaches review, filing is blocked
before a trusted staff click, scripted DOM clicks cannot approve the review,
changed review values prevent submission, certificate return follows simulated
staff payment, and post-submission interruption becomes uncertain without retry.
They do not use the real portal. Other companion tests cover URI/origin pairing,
HTTP redirect refusal, no automatic mutation retries, amount/reference parsing,
unverified profiles and XML schema/party data.

PDF text-only tests emit existing pdfjs warnings about optional canvas/font
rendering dependencies. No rendering is used by the certificate check.

Still required before live use: Windows vault/ACL/native handler installation,
actual ITP selector/signature/payment-boundary mapping, and an explicitly
authorised end-to-end contract acceptance. The example map remains unverified.
Published DTD structural validation uses only the equivalent deterministic
landlord/tenant production described in the setup guide; no IRD acceptance is
claimed. No changes have been pushed, merged or deployed.
