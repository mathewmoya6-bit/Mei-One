# Provider setup fees and zero-commission implementation — review notes

This branch stages implementation code only. It has not been merged, deployed, or applied to the linked Supabase project.

## Commercial rules implemented in the branch
- BASIC: KES 100 one-off.
- PROFESSIONAL: KES 1,500 one-off.
- BUSINESS: KES 2,500 one-off.
- 0% service commission. Admin service pricing no longer offers a commission editor; database triggers force service commission to zero.
- Applicant selects package at submission. Server-side trigger snapshots the authoritative package amount.
- Provider application submission immediately starts the one-off M-Pesa STK payment after required application fields and evidence are saved.
- A Safaricom-verified successful setup payment automatically approves and provisions the provider account. Each selected service category remains pending until its required evidence is reviewed and the category is separately approved.

## Changed files
- `supabase/migrations/20261202080000_provider_setup_fees_zero_commission.sql`
- `supabase/functions/provider-setup-mpesa-stkpush/index.ts`
- `supabase/functions/provider-setup-mpesa-callback/index.ts`
- `supabase/config.toml`
- `public/partner-apply.html`
- `public/js/provider-apply.js`
- `public/provider-application-status.html`
- `public/js/admin-provider-review.js`
- `public/js/admin-extra.js`

## Payment implementation
- Dedicated provider setup ledger and dedicated Edge Functions; marketplace payment tables/functions/callbacks are not changed.
- PayBill shortcode fixed to 4095377; STK transaction type is CustomerPayBillOnline.
- STK endpoint requires signed-in applicant ownership, resolves fee from the application snapshot, prevents active duplicate attempts, records the attempt, and only returns accepted STK status (not paid status).
- Callback is configured with JWT verification disabled for Safaricom. It matches checkout and merchant request references, validates callback receipt and exact amount, performs Safaricom STK Query, then calls a service-role-only atomic finalization RPC.
- Partial unique index prevents concurrent active attempts per application; unique receipt and checkout references prevent reuse.
- Application payment state transitions and package amount snapshots are guarded in the database. Final provider approval requires a matching paid ledger row.
- Admin view shows setup payment history; applicant status page offers the M-Pesa prompt only when the application is awaiting payment or a prior attempt failed.
- No automated applicant email/SMS has been added. Applicant can check the application status page; notification delivery requires a separately approved messaging integration.
- No automatic refund is implemented. A post-payment rejection requires a separately approved refund process.

## Required Supabase function secrets/configuration
Existing project secrets must be checked before deployment; never paste secret values into Git:
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `PROVIDER_SETUP_MPESA_CONSUMER_KEY`
- `PROVIDER_SETUP_MPESA_CONSUMER_SECRET`
- `PROVIDER_SETUP_MPESA_PASSKEY`
- `PROVIDER_SETUP_MPESA_SHORTCODE=4095377`
- `PROVIDER_SETUP_MPESA_ENVIRONMENT=sandbox` for isolated sandbox tests; set to `production` only during the approved live cutover.
- `PROVIDER_SETUP_MPESA_TRANSACTION_TYPE=CustomerPayBillOnline`
- `PROVIDER_SETUP_MPESA_CALLBACK_URL=https://<project-ref>.supabase.co/functions/v1/provider-setup-mpesa-callback`
- `ALLOWED_ORIGINS` must include `https://mei-one.com`

Provider setup now reads only the dedicated `PROVIDER_SETUP_MPESA_*` credential namespace. It does not fall back to shared `MPESA_*` credentials. The provider callback URL is also separate. Do not overwrite marketplace `MPESA_*` credentials or `MPESA_CALLBACK_URL`. Configure provider credentials as separate Supabase Edge Function secrets before deployment; never copy production credentials into sandbox or vice versa.

## Validation status
- Source files and existing database definitions were inspected before writing the branch.
- GitHub read-back confirmed all staged files and the new callback JWT setting.
- GitHub Actions validation run #1 passed on commit `51214dc6970750145cf5be0306cbb2b216d4fc7a`: Deno type-check for both provider payment Edge Functions, Node syntax checks for the provider/admin JavaScript, and PostgreSQL SQL parsing of the migration. This is source validation, not a database migration/runtime test.
- No secrets were read or changed; no Supabase migration was applied; no Edge Function deployed; no Vercel production deployment made.
- The migration preserves finalized financial rows by not updating the financial ledger; new and recalculated rows are forced to 0% service commission. Existing service catalogue commission columns are set to zero when the migration is applied.
- Marketplace payment logic and marketplace supplier margins remain out of scope and unchanged.

## Review checklist before merge/deploy
1. The migration and core behavior tests passed against a disposable PostgreSQL 17 fixture in CI. Before production, still validate against a full disposable Supabase schema or equivalent full-schema clone.
2. Disposable-database RLS and privilege tests passed. Run Supabase security/performance advisors and verify RLS against the full Supabase schema before release.
3. Deno type-check has passed in GitHub Actions; Deno lint remains outstanding.
4. Test successful, failed, cancelled, timeout, duplicate callback, amount mismatch, receipt reuse, retry and callback-retry paths using Safaricom sandbox.
5. Test applicant isolation, admin preliminary review, payment, final approval, category verification and public listing.
6. Confirm all new service financial calculations are zero commission and finalized historical records are byte-for-byte unchanged.
7. Verify marketplace checkout/callback/reconciliation remain unaffected.
8. Confirm the new callback URL and required secrets in Supabase without changing marketplace secrets.
9. Obtain separate explicit approval before merging, applying production migrations, deploying functions or activating fees.

## Package-limit validation follow-up — 3 December 2026

The Basic package limit is now enforced in both the application UI and the database:
- The application form blocks selection of a second category for BASIC.
- A database trigger enforces the one-category limit for direct API inserts and updates.
- The trigger locks the parent application row while checking the category count, serializing concurrent category additions for the same application.
- The trigger handles INSERT and UPDATE separately so it never reads the unassigned OLD record during INSERT.
- The package snapshot trigger also rejects changing an existing multi-category application to BASIC.
- Execution privileges are explicitly revoked from `PUBLIC`, `anon`, and `authenticated` on all new `SECURITY DEFINER` trigger functions; only the intended authenticated admin RPC and service-role finalizer retain explicit execution grants.

Static source checks on the latest branch confirmed balanced SQL function delimiters, the Basic limit guards, package amounts, preliminary-review and final-payment guards, zero commission, callback merchant/checkout reference checks, STK Query reconciliation, and the dedicated callback JWT configuration.

GitHub Actions run #27 passed Deno type-check, Node JavaScript syntax checks, PostgreSQL SQL parsing, and the migration plus runtime/RLS tests against a disposable PostgreSQL 17 fixture. The tests cover package prices, Basic category limit and downgrade guard, preliminary review, payment finalization/idempotency, amount and merchant mismatch rejection, final activation gates including the legacy partner route, zero commission, preservation of a finalized historical row, applicant/admin RLS, public package visibility, and RPC privileges. This fixture is not a full production schema clone. Browser automation, live Supabase RLS/advisors, and Safaricom sandbox tests remain outstanding. No production migration or Edge Function deployment was performed.

## Follow-up source/schema review — 2 December 2026

Read-only comparison against the current MEI One production schema confirmed the migration's existing dependencies and column types for:
- `partner_applications`, `partner_application_subservices`, `partner_subservices`, and `partners`;
- `admin_users` and its `user_id`, `role`, and `is_active` authorization fields;
- `services.commission_pct`;
- `service_request_costs` and `service_request_financials`, including their numeric, JSONB, and status columns.

Follow-up corrections staged in this PR:
- The STK handler now checks both ledger and application-state updates after an explicit Safaricom rejection.
- A repeated failure callback can resynchronise an application that was left pending by a transient database error, without downgrading an already-paid application.
- Fixed the trigger-function dollar-quote delimiter in the migration.
- Added a database trigger on `partners` to prevent the legacy `admin_set_partner_status` route from approving a service-provider profile without a matching paid setup-fee ledger entry.
- Tightened payment finalization to require an exact merchant-request reference match.
- Made failure callbacks conditional on the ledger still being pending/processing, preventing a late failure callback from overwriting a successfully finalized payment.
- Check callback payload persistence errors rather than silently acknowledging them.
- Release a payment attempt for retry when token acquisition fails before an STK request is submitted. If the STK request may have reached Safaricom but its response is ambiguous, keep the attempt locked for manual reconciliation rather than risk a duplicate charge.

Read-only verification confirmed the legacy provider profile guard prevents non-admin users from changing provider status/type, and the existing final-approval RPC is still protected by the application-level verified-payment trigger.

Still not verified: execution against a full disposable Supabase schema, Deno lint, live Supabase RLS/advisors, Safaricom sandbox tests, and browser end-to-end tests. Deno type-check, frontend JavaScript syntax, SQL parsing, and PostgreSQL 17 migration/runtime/RLS fixture tests passed in [GitHub Actions run #27](https://github.com/mathewmoya6-bit/Mei-One/actions/runs/47103290386). A Vercel preview for commit `73b2dc263d7b94a130913e30fe340472a18a213d` is READY at https://mei-rl7ypqoks-mathewmoya6-2641s-projects.vercel.app. No production schema, data, secrets, Edge Functions, or production deployment were changed.


## Credential isolation and lint follow-up — 3 December 2026

- Provider setup STK and callback now read only the dedicated `PROVIDER_SETUP_MPESA_*` secret namespace. They do not fall back to shared marketplace `MPESA_*` credentials.
- The provider callback URL remains separately configured. Marketplace callback configuration is unchanged.
- The first Deno lint run (#35) exposed explicit `any` types in both payment handlers. These were replaced with guarded `unknown`/record types and a typed Supabase client reference.
- The corrected lint has not yet been verified by a passing workflow run.
- No provider secrets were configured or inspected, and no functions were deployed. Set dedicated provider secrets in Supabase before deployment; use sandbox credentials for sandbox tests. Keep marketplace secrets untouched.


## Automatic provider approval after verified setup payment — 21 December 2026

- Production migration `20261221124442_auto_approve_provider_after_verified_setup_payment` is applied.
- `finalize_provider_setup_payment` now atomically finalizes the verified payment, creates or updates the applicant's `service_provider` partner profile, inserts selected `partner_subservices` as pending, and marks the application approved.
- The function remains executable only by `service_role`; ordinary authenticated users cannot call the payment finaliser.
- Duplicate successful callbacks are idempotent and confirm the same provider profile and category links without duplicating them.
- An account that already has a different partner type is held for manual support review. A rejected or otherwise ineligible application is not automatically approved.
- The provider profile is created with `is_verified=false` and offline. Requested service categories remain pending and are not added to dispatch service codes until separately approved.
- The applicant-facing form now explains that verified payment automatically approves the provider account, while service-category verification remains separate. The admin console no longer offers a manual final-approval button.
- Production database migration and function privilege checks passed. No live Safaricom payment was initiated as part of this change; the Daraja callback and automatic approval path still require a controlled end-to-end payment test before the payment flow can be certified.
- Vercel deployment of the latest frontend commits is currently blocked by the Vercel API deployment quota (HTTP 402, `api-deployments-free-per-day`, retry after 24 hours). The GitHub commits are on `main`; the last confirmed production Vercel deployment predates these UI copy/admin-console updates.