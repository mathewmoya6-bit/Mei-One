# MEI One FastAPI backend

This directory replaces the former Express backend.

## Render
- Runtime: Python 3
- Root directory: backend
- Build: pip install -r requirements.txt
- Start: uvicorn main:app --host 0.0.0.0 --port $PORT
- Health check: /health

## Required existing Render environment variables
Keep the current production values; do not rotate credentials:
SUPABASE_URL
SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
FRONTEND_ORIGINS
MPESA_CONSUMER_KEY
MPESA_CONSUMER_SECRET
MPESA_PASSKEY
MPESA_SHORTCODE=4095377
MPESA_ENV=production
MPESA_CALLBACK_URL=https://mei-one-backend.onrender.com/api/callbacks/shop

Provider compatibility variables remain unchanged:
PROVIDER_SETUP_MPESA_CONSUMER_KEY
PROVIDER_SETUP_MPESA_CONSUMER_SECRET
PROVIDER_SETUP_MPESA_PASSKEY
PROVIDER_SETUP_MPESA_SHORTCODE
PROVIDER_SETUP_MPESA_ENVIRONMENT
PROVIDER_SETUP_MPESA_CALLBACK_URL

## Payment safety
Shop setup STK initiation runs directly from FastAPI to Safaricom Daraja. Shop callbacks are processed directly in FastAPI and verified through STK Query before the existing atomic Supabase finalizer is called. Pending/processing attempts block duplicate prompts. Timeouts and uncertain results remain pending for reconciliation.

Provider and marketplace compatibility routes still call their existing Edge Functions. Do not delete those functions as part of this shop migration. Supabase remains the database, authentication and storage provider. No schema migration is required.
