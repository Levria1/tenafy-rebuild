# Windows stamping workstation

Install the review-only Windows helper from the [Tenafy Stamp Duty Helper repository](https://github.com/Levria1/Tenafy-Stamp-Duty-Helper). Use the helper and portal mapping from the same release. The mapper must pass attended acceptance before a workstation can claim a job.

1. In Tenafy open **Prepare stamping** for the specific signed document and review the fields against the signed PDF.
2. Click **Prepare on Windows PC**. The installed handler receives a short-lived, one-use launch link. Sign in directly in the eTAX browser.
3. The helper fills and verifies the application, sends `review_ready` to Tenafy and leaves **Sign & Submit** open.
4. Staff handle filing and payment in the portal. Afterward, staff can verify and attach the certificate to the original job in Tenafy.

The current mapping supports standard Hong Kong property addresses, unadjusted monthly rent for terms over one year, the landlord as applicant, zero duplicates and up to four tenants. Use the manual eTAX workflow for agreements outside this scope.

See the [companion contract](companion-contract.md) for endpoints and synthetic staging checks.
