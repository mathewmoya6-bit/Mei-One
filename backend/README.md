# MEI One FastAPI backend

This is the Python FastAPI backend for MEI One. Render hosts the API; Supabase remains the authentication, database and storage platform.

## Render service
- Runtime: Python 3
- Root directory: backend
- Build command: `pip install -r requirements.txt`
- Start command: `uvicorn main:app --host 0.0.0.0 --port $PORT`
- Health check path: `/health`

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
