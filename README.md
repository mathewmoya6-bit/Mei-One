# MEI One

MEI One is a Kenyan services and marketplace platform. The production website is hosted on Vercel. Supabase remains the system of record for authentication, PostgreSQL data, and file storage.

## Backend migration

The new Render API is being introduced in stages in `backend/`. Existing Supabase Edge Functions remain live until their replacements have been migrated, tested against the production schema, and explicitly switched over. Do not disable existing payment functions during this transition.

### Current backend foundation

- FastAPI service with Render health endpoint.
- Supabase access-token validation through Supabase Auth.
- Central environment configuration.
- Daraja OAuth client foundation for production Paybill `4095377`.
- CORS restricted to the MEI One website.
- Render Blueprint at `render.yaml`.

The API does not yet initiate STK pushes or process payment callbacks. Those routes will only be enabled after the existing shop, supplier, professional-provider, and marketplace payment workflows are migrated with idempotency, callback verification, retry protection, and database finalization tests.

## Local backend development

See [backend/README.md](backend/README.md).

## Production boundaries

- Never put the Supabase service-role key or Daraja credentials in frontend files.
- Do not change the Supabase database or existing production payment flows as part of the initial API deployment.
- Deploy the Render API in parallel, validate it, then move one endpoint group at a time.
