# MEI One Render API

This service is the new backend foundation for MEI One. The public website remains on Vercel. Supabase remains the system of record for authentication, PostgreSQL data, and storage.

## Local run

```bash
python -m venv .venv
# Windows: .venv\\Scripts\\activate
# macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

## Required Render environment variables

- `ENVIRONMENT=production`
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (the current Supabase publishable/anon key)
- `SUPABASE_SERVICE_ROLE_KEY` (server-side secret only; never expose to browser code)
- `MPESA_ENV=production`
- `MPESA_CONSUMER_KEY`
- `MPESA_CONSUMER_SECRET`
- `MPESA_PASSKEY`
- `MPESA_SHORTCODE=4095377`
- `MPESA_CALLBACK_BASE_URL` (set after Render service URL is assigned)
- `ALLOWED_ORIGINS_CSV=https://mei-one.com,https://www.mei-one.com`

The app deliberately does not initiate payments yet. The Daraja client is only a credential/connectivity foundation. Existing Supabase payment functions remain active until each payment type and callback is migrated, tested against the live schema, and switched over deliberately.

## Endpoints

- `GET /` service identity
- `GET /health` Render health check
- `GET /api/v1/readiness` configuration readiness (never returns secrets)
- `GET /api/v1/auth/me` validates the caller's Supabase access token

API docs are available at `/api/docs` outside production.
