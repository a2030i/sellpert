# Noon connector: retirement evidence and restart plan

Date: 2026-12-07. Repository inspected at `49054669926ba07c528dc87086866d921175d7eb`,
matching remote main at inspection. Status: discovery/design only; no connector,
migration, credential configuration, provider call or deployment added by this review.

Handoff update: Rakan will develop the Noon connector with Claude. Do not start
connector implementation from this document. The earlier restart sequence below
is a proposal for that team; the supplied Noon response is recorded at the end.

## What the history establishes

[Commit a69167dd](https://github.com/a2030i/sellpert/commit/a69167dd5f391b0f60b9fed1ecbab448be636231)
(2026-08-10), titled `refactor: retire billing and legacy integrations`, removed
`sync-noon`, the shared `marketplace-oauth` handler, the old Amazon handler and
other retired integrations/billing paths. This was a broad retirement change.
Neither its message nor the inspected changes establishes a Noon refusal or
identifies a particular production incident as the reason. The underlying business
decision and any previous incident root cause are **NEEDS_CONFIRMATION**: supply
the original decision or incident record before attributing a motive.

The associated [migration](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/supabase/migrations/20260810180331_remove_retired_integrations_and_billing.sql)
preserved imported business data, but included deletion of Amazon/Noon credential,
sync queue and sync log rows, removal of shared OAuth state, and narrowing of the
credential platform constraint. Do not describe this as deleting just a button.
Whether those statements actually ran against Production was not checked here.
Do not replay or reverse that migration to restore Noon.

Current Noon file imports remain in the application. Omniful observations are a
separate shadow path; neither proves a working direct Noon connector. Amazon was
subsequently restored separately. Current committed credential constraints and
the latest account-aware scheduler allow Trendyol/Amazon, not Noon:

- [Amazon credential migration](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/supabase/migrations/20261126120000_amazon_sp_api_connection.sql).
- [Account-aware scheduler](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/supabase/migrations/20261127102130_marketplace_account_queue.sql).
- [Queue dispatch](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/supabase/functions/queue-worker/index.ts).
- [Merchant integrations](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/src/pages/Integrations.tsx).

## Why the removed implementation must not be restored unchanged

These findings are from `a69167dd^:supabase/functions/sync-noon/index.ts`, not a
claim that they caused a verified production incident:

| Old behavior | Restart requirement |
| --- | --- |
| Assumed JWT-bearer exchange at `idp.noon.partners/token`, then Bearer requests to `api.noon.partners/seller/v1/order` | Implement the currently documented authentication contract; do not assume those historical endpoints remain valid. |
| Conventional refresh-token OAuth handling | Use Noon's documented integrator flow and seller-specific service-account credentials. |
| Several guessed response/amount field alternatives | Pin each supported API schema and explicitly define totals, tax, discounts, shipping, currency and fee sources. Reject unexpected shapes. |
| Order upserts include `platform_fee: 0`; daily upserts include zero fees, margin and ad spend | An order refresh must not erase financial evidence; missing fees/costs remain incomplete. Reuse the existing performance rebuild/source rules. |
| Joins several item SKUs into one string; key is merchant/platform/order | Preserve individual lines, variants and original provider IDs, scoped to the verified selling account. |

## Confirmed public documentation, not Sellpert account approval

The [authentication guide](https://noon-docs.noonpartners.dev/docs/authentication/authenticating-requests)
documents an RS256 JWT using service-account credentials, exchanged at
`https://noon-api-gateway.noon.partners/identity/public/v1/api/login` for a session
cookie. API requests require an identifying User-Agent. Keys and cookies stay on
the server; neither is frontend configuration.

The [integrator OAuth guide](https://noon-docs.noonpartners.dev/docs/authorization/getting-credentials-oauth)
requires an approved active Integration Access client and an integrator service
account with OAuth Admin and User Admin roles. Seller consent ultimately produces
a service-account credential scoped to the seller project, rather than merely a
long-lived merchant refresh token.

The [implementation guide](https://noon-docs.noonpartners.dev/docs/authorization/quickstart-oauth)
describes PKCE S256, the consent callback, then authenticated token creation and
exchange. Proposed Sellpert callback: `https://app.sellpert.com/integrations/noon/callback`.
This route is **not implemented or registered** by this document.

The [domain inventory](https://noon-docs.noonpartners.dev/docs/overview/api-domains)
and [report-category API](https://noon-docs.noonpartners.dev/docs/api-reference/impex/impex-service-get-export-category-list)
are discovery entry points. Their presence does not establish access to FBN
orders, historical sales, statements, settlements or advertising for Sellpert.
Do not substitute FBPI warehouse fulfillment APIs for all marketplace sales.

## Proposed implementation sequence

1. Confirm the approved integration route, seller projects/countries, FBN versus
   FBP/FBPI scope, required data domains and documented historical limits. Obtain
   sanitized schemas/examples and financial field definitions, not credentials
   through chat. **NEEDS_CONFIRMATION**: the technical portion of Noon's reply.
2. Implement server-side authentication and merchant consent in an isolated PR.
   Bind expiring, single-use hashed state to the authenticated actor, workspace
   and intended selling-account operation. Keep the PKCE verifier server-side.
   Preserve MFA/actor checks; verify the returned seller project before storing
   encrypted credentials. Redact provider errors and reject arbitrary endpoints.
   Test replay, expiry, wrong workspace, concurrent linking and access revocation.
3. Add only the confirmed read operations, with bounded pages/duration, resumable
   progress, rate-limit handling and independent stages per data domain. No live
   stock/price/order-status mutations as tests. Do not blindly retry one-use OAuth
   exchanges after an uncertain outcome; reconcile or restart consent safely.
4. Reuse [account scoping](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/supabase/functions/_shared/marketplaceAccountScope.ts)
   and [catalog identity handling](https://github.com/a2030i/sellpert/blob/49054669926ba07c528dc87086866d921175d7eb/supabase/functions/_shared/marketplaceProducts.ts).
   Preserve provider IDs and provenance; never assign legacy imports to the first
   connected seller or merge products solely by a similar name. Keep channel
   stock separate from physical warehouse totals.
5. Propose additive migrations for credentials/state and any confirmed schema
   needs, then scheduler/worker integration. Review the latest schema, grants,
   RLS and dynamic SQL before writing them. Applying migrations or releasing the
   connector requires a separate explicit request for the target environment.
6. Reconcile one consenting seller's scoped orders, products, inventory and
   supported financial records. Retain Noon imports for data domains the API
   cannot supply. Any switch to an authoritative API source is a documented,
   account/domain-specific cutover, not an automatic global upload ban.

## Acceptance evidence and rollback

- Repeating an identical sync creates no extra canonical products, order lines
  or transactions and does not double stock, sales or fees.
- Two Noon accounts in one workspace stay separate; selected-account counts and
  combined views reconcile. Cross-workspace access is denied server-side.
- Order refreshes preserve reconciled fees; unknown amounts show incomplete
  status. Financial matching records the original field, currency and source.
- Local mocked failure tests cover malformed/partial pages, timeout, 401, 403,
  429, 5xx and concurrent resume. They are not live authorization evidence.
- Noon's [static sandbox](https://noon-docs.noonpartners.dev/docs/overview/sandbox)
  can validate API shapes, but login uses the production host and business
  permissions are not validated by mock responses. Use it only after secure
  credential setup; this review made no authenticated calls.
- Rollback disables new scheduling/connection use, retains historical records
  and lineage, and reconciles any partial imports. Credential revocation is a
  deliberate operation. Do not delete data or replay the retirement migration.
- Before any future removal, document what is disabled, what is retained and
  whether credential/log deletion is proposed. Destructive production changes
  need explicit approval for that concrete action.

## Review result

Reviewed local history, the current integration/queue/account paths, relevant
migrations and the linked public Noon documentation. Only documentation changed.
No live access, production schema, merchant data or historical incident claim
was validated. At the initial review, the approved Noon scope and credentials
were unconfirmed. See the subsequent supplied technical response below.

## Handoff: Noon response and owner decisions

Source: Rakan's message relayed by the owner in this conversation. These are
reported provider details, not independently tested API behavior or proof of
Sellpert's approved/active client. This response resolves the initial request for
a technical scope description; actual access remains **NEEDS_CONFIRMATION**.

| Area | Supplied technical response |
| --- | --- |
| FBPI orders | `ListFbpiOrders` and `GetFbpiOrder`. |
| Orders across fulfillment types | Export `noon_noonoms_ordersexport`, including FBN and FBP; `is_fulfilled_by_noon=true` selects FBN. FBP rows in this export lack price and `partner_sku`. |
| Fees and settlements | No fees API; financial exports include `noon_financeweb_transactionviewreportonitemlevel` and `noon_financeweb_invoicesandcreditnotes`. Refunds appear in financial exports after processing. |
| Advertising | Not available through the connection. |
| OAuth | One client for all merchants, granting full Project Owner access to the merchant project. |
| Test environment | Static Sandbox only; no separate OAuth test environment. |
| Limits | Most APIs: 1,500 requests per 60 seconds. Exports: per type and per project, see the correction below (the original reply said two of the same type per 30 minutes). Verify endpoint-specific limits when implementing. |
| Registration | Separate integrator project; service account with OAuth Admin and User Admin; OAuth client with callback on our domain; review can take up to two weeks. |

Correction from Noon (2026-12-08, relayed by the owner; reported, not tested):

| Export | Limit per project | Notes |
| --- | --- | --- |
| `noon_noonoms_ordersexport` | 3 exports per 30 minutes | Orders across FBN and FBP. |
| `noon_catalog_catalogexport` | 2 exports per 30 minutes | Refreshed by Noon about every 30 minutes. May supply the FBP price and `partner_sku` missing from the orders export (`NEEDS_CONFIRMATION` against a real file). |

Scheduling must stay within these limits and must not request a new catalog
export more often than its refresh interval.

Owner decisions recorded for the handoff:

- Rakan and Claude own Noon connector development. This work stops at the
  investigation and document handoff; no connector is being built here.
- The platform will also serve independent merchants who connect their own
  accounts. Onboarding and account isolation must cover that audience.
- Amazon is currently a draft application according to the supplied message.
  Rakan will handle submitting it for publication before public platform launch.
  Submission and actual approval are separate milestones; neither is verified here.

Implications for the implementing team:

- Clearly explain the reported Project Owner grant during consent. Restrict the
  connector's implemented operations even when provider credentials are broader;
  a read-only first release does not make the provider grant read-only.
- Do not fill absent FBP prices or SKUs with zero or guessed matches. Confirm a
  complementary source and stable join keys; expose unmatched/incomplete rows.
- Keep advertising imports available. Assess each other import domain separately
  before changing its availability; successful OAuth does not mean complete data.
- Schedule and deduplicate export requests by seller project and export type,
  resume existing jobs and avoid retry loops that exhaust the export allowance.
- Reconcile item-level financial exports, refunds and invoices without counting
  the same event twice. Confirm amount definitions and matching keys before
  changing canonical financial values.

No code, schema, live configuration or merchant data was changed for this handoff.
