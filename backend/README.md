# MEI One FastAPI backend

This is the Python FastAPI backend for MEI One. Render hosts the API; Supabase remains the authentication, database and storage platform.

## Render service
- Runtime: Python 3
- Root directory: backend
- Build command: `pip install -r requirements.txt`
- Start command: `uvicorn main:app --host 0.0.0.0 --port $PORT`
- Health check path: `/health` (liveness)
- Readiness endpoint: `/ready` (checks production configuration and Supabase Auth reachability)
- Runtime: Python 3 (the Render service must be configured as a Python web service, not Node)

## Required Render environment variables

Keep existing Supabase and Daraja secrets private. Do not paste secrets into chat or commit them.

Supabase:
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `FRONTEND_ORIGINS=https://mei-one.com,https://www.mei-one.com`

Main Daraja account (PayBill 4095377, production):
- `MPESA_CONSUMER_KEY`
- `MPESA_CONSUMER_SECRET`
- `MPESA_PASSKEY`
- `MPESA_SHORTCODE=4095377`
- `MPESA_ENV=production`
- `MPESA_CALLBACK_URL=https://mei-one-backend.onrender.com/api/callbacks/shop`
- Optional override: `MPESA_MARKETPLACE_CALLBACK_URL=https://mei-one-backend.onrender.com/api/callbacks/marketplace` (otherwise derived from `MPESA_CALLBACK_URL`)

Provider setup Daraja account:
Provider-specific Daraja variables are optional. If omitted, the provider route reuses the configured main Daraja credentials and derives its callback URL from `MPESA_CALLBACK_URL`. To use a separate provider Daraja account, set `PROVIDER_SETUP_MPESA_CONSUMER_KEY`, `PROVIDER_SETUP_MPESA_CONSUMER_SECRET`, `PROVIDER_SETUP_MPESA_PASSKEY`, `PROVIDER_SETUP_MPESA_SHORTCODE=4095377`, `PROVIDER_SETUP_MPESA_ENVIRONMENT=production`, `PROVIDER_SETUP_MPESA_TRANSACTION_TYPE=CustomerPayBillOnline`, and `PROVIDER_SETUP_MPESA_CALLBACK_URL=https://mei-one-backend.onrender.com/api/callbacks/provider`.

The Safaricom callback URLs above must match the deployed Render service exactly. Do not switch off or delete the existing Supabase Edge Functions until the Render service is deployed, health-checked, and real callback tests have passed.

## Payment processing
- Shop setup payments: FastAPI initiates STK, validates callbacks with Safaricom STK Query, and invokes `finalize_marketplace_shop_setup_payment`.
- Provider setup payments: FastAPI initiates STK, validates callbacks with STK Query, and invokes `finalize_provider_setup_payment`.
- Marketplace order payments: FastAPI initiates STK and invokes `mei_finalize_marketplace_mpesa_payment` only after callback and STK Query validation.
- Marketplace payment status is read-only and checks order/payment consistency.
- Active payment attempts block duplicate prompts. Uncertain STK outcomes must be reconciled before retrying.
- Supabase atomic finalizers remain in place; no production schema migration is required by this backend change.

## API health
- `GET /`
- `GET /health`
- Interactive API documentation: `/docs`


## Production application safeguards
- Explicit CORS allowlist for the MEI One frontend origins; no wildcard origin with credentials.
- Request IDs are validated or generated and returned in `X-Request-ID` for support correlation.
- Security response headers include content-type sniffing protection, frame denial, referrer policy, permissions policy and HSTS on HTTPS requests.
- API responses are marked non-cacheable.
- Unexpected exceptions are logged with request IDs and return generic client-safe error responses.
- `/health` is a liveness probe; `/ready` validates required environment configuration and Supabase Auth reachability without disclosing secret values.
- Production readiness requires HTTPS Supabase and frontend origins, production Daraja mode, configured Daraja credentials, PayBill 4095377 and an HTTPS callback URL.
- Logs include request method, path, status and duration. Never log bearer tokens, service-role keys, Daraja secrets, passkeys or full callback payloads.

## Release checklist
1. Confirm Render runtime is Python 3, root directory is `backend`, and the deployed branch is `main`.
2. Confirm the build and start commands above.
3. Confirm all required Supabase and Daraja environment variables are present in Render without copying secrets into source control.
4. Confirm `/health` returns 200 and `/ready` returns 200.
5. Test sign-in, admin authorization, shop edit/save, shop STK, provider STK and marketplace STK in a controlled test.
6. Confirm callback URLs in Daraja match the deployed API and test successful, failed, duplicate and delayed callbacks.
7. Reconcile existing pending attempts before asking anyone to retry payment.
8. Keep legacy Edge Functions until the new callbacks have passed end-to-end verification.
