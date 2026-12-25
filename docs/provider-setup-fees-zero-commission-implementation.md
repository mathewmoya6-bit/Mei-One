# MEI One Provider Setup Fees — Staged Implementation

Status: preparation only. Do not deploy, apply migrations, or activate charges until implementation review and explicit production approval.

## Approved commercial model
- Basic: KES 100 one-off.
- Professional: KES 1,500 one-off (recommended).
- Business: KES 2,500 one-off.
- Provider service commission: 0% on new service transactions.
- Providers retain 100% of agreed service earnings. Any payment-processing charge must be separately configured and disclosed; no rate is currently active.

## Payment timing
1. Applicant submits provider application and selects a package.
2. Admin performs preliminary eligibility/document review.
3. If preliminarily accepted, the application moves to an awaiting-setup-payment state and the applicant receives a payment request.
4. Payment is initiated through a dedicated provider setup-fee PayBill STK flow.
5. A server-side callback verifies the M-Pesa result, exact amount, account/reference and application linkage; duplicate callbacks are idempotent.
6. Admin completes verification and category approval. Only the existing approval workflow can activate a public provider profile.
7. Rejection before payment means no payment is requested. If an application is rejected after payment, refund handling must be explicitly defined and recorded; do not promise automatic refunds.

## Architecture and safeguards
- Keep marketplace checkout, marketplace M-Pesa STK, callbacks, reconciliation and supplier payment logic unchanged.
- Add a separate provider setup package catalogue and immutable price snapshot per application/payment.
- Add a dedicated provider setup payment ledger with unique M-Pesa checkout/request and receipt references, status history, amount, currency, payer, application, timestamps and reconciliation metadata.
- Never trust package price or amount supplied by the browser. Resolve the active package and amount server-side.
- Verify authenticated applicant ownership for initiation/status reads; callback endpoint validates Safaricom callback structure and correlates to a pending request.
- Use idempotency/unique constraints to prevent duplicate payment credits and cross-application receipt reuse.
- Do not activate a provider from payment success alone. Payment status and admin approval remain separate gates.
- Do not use the existing generic M-Pesa functions without first confirming their actual deployed source and current PayBill transaction configuration. Audit found the generic deployed `mpesa-stkpush` source is a sample handler, while marketplace-specific functions exist separately.
- Do not modify M-Pesa secrets, shortcode, callback URLs, or deploy Edge Functions as part of this preparation.

## Commission removal
- Audit found `public.services.commission_pct` is 15 for all 11 service records.
- `public.calculate_service_request_financials(uuid)` independently hardcodes 0.15 and records the rate/formula in calculation snapshots.
- `public.admin_set_service_pricing(uuid,numeric,numeric,numeric)` accepts a commission argument and calls the v2 pricing routine.
- Admin UI exposes commission editing.
- Prepare a reviewed migration to set the service commission default to zero, constrain new pricing writes to zero, and replace the financial calculation logic so future calculations use 0.00. Preserve already-finalized financial snapshots; do not rewrite completed historical records.
- Identify all other functions, triggers, views, reports and frontend calculations that read or write commission before applying the migration. Marketplace product margin/handling fee logic is not service commission and must remain separate.

## Current audit observations
- No active rows in `payment_processing_rates`.
- Provider application currently has no setup package/payment stage.
- Provider application Edge Function currently accepts optional auth and inserts a `partner_applications` row; provider-specific authenticated registration flow must be reconciled with that implementation before code changes.
- Existing provider approval, category verification, document storage and public listing controls must remain authoritative.

## Required implementation/test gates
- Migration dry-run against current schema and rollback plan.
- RLS tests: applicant can only see own package/payment; admin-only review actions; callback cannot be invoked as a user to forge payment.
- M-Pesa tests: successful, failed, cancelled, timeout, duplicate callback, wrong amount, wrong account reference, reused receipt, callback-before-pending and reconciliation recovery.
- Application tests: preliminarily accepted -> unpaid -> paid -> final approval; rejected before payment; rejected after payment/refund workflow; package upgrade and price snapshot.
- Finance tests: new calculation gives 0 commission; historical finalized snapshots remain unchanged; pass-through costs remain excluded; marketplace calculations unaffected.
- Frontend/admin tests: package display, preliminary review state, payment status, verification, final activation.
- No production activation until all gates pass and a separate explicit approval is received.

## Proposed package definitions
| Code | Name | One-off KES | Entitlements |
|---|---|---:|---|
| BASIC | Basic | 100 | Profile setup, one category listing, standard directory visibility |
| PROFESSIONAL | Professional | 1500 | Profile setup, verification processing, document assistance, directory listing |
| BUSINESS | Business | 2500 | Business profile, multiple service categories, team details, assisted onboarding |

Entitlements must not bypass required documents, category-level verification, admin approval, or public listing rules.
