import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}
function bearer(req: Request) {
  const m = (req.headers.get("Authorization") ?? "").match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() ?? "";
}
function pathValue(value: unknown, path: string): unknown {
  if (!path || path.length > 160) return undefined;
  return path.split(".").reduce<unknown>((current, key) => {
    if (!current || typeof current !== "object" || key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
    return (current as Record<string, unknown>)[key];
  }, value);
}
function safeText(value: unknown, max = 5000): string | null {
  if (value === null || value === undefined) return null;
  const result = String(value).trim();
  return result ? result.slice(0, max) : null;
}
function safeImages(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map((v) => String(v ?? "").trim())
    .filter((v) => /^https:\/\//i.test(v) && v.length <= 2048);
}
function containsSecretKeys(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 5) return false;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/(secret|token|password|api[_-]?key|credential|private[_-]?key)/i.test(key)) return true;
    if (containsSecretKeys(child, depth + 1)) return true;
  }
  return false;
}
function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function syncAccount(admin: ReturnType<typeof createClient>, account: Record<string, unknown>) {
  const accountId = String(account.id);
  const provider = String(account.provider_code ?? "");
  const startedAt = new Date().toISOString();
  const { data: run, error: runError } = await admin.from("marketplace_supplier_sync_runs")
    .insert({ supplier_account_id: accountId, run_type: "catalogue", status: "running", started_at: startedAt })
    .select("id").single();
  if (runError || !run) return { success: false, account_id: accountId, error: "Could not create sync audit record." };
  const runId = run.id;
  let seen = 0, created = 0, updated = 0, skipped = 0, errors = 0;
  try {
    if (account.approval_status !== "approved" || account.connection_status !== "active") {
      throw new Error("Supplier account must be approved and active before synchronisation.");
    }
    if (provider === "local_shop" || provider === "manual") {
      await admin.from("marketplace_supplier_sync_runs").update({
        status: "skipped", finished_at: new Date().toISOString(),
        error_summary: "This supplier is managed through the native MEI One seller portal; no external feed is configured.",
      }).eq("id", runId);
      return { success: true, skipped: true, account_id: accountId, reason: "native_seller_portal" };
    }
    if (provider === "aliexpress") {
      await admin.from("marketplace_supplier_sync_runs").update({
        status: "skipped", finished_at: new Date().toISOString(),
        error_summary: "AliExpress Open Platform adapter and approved API credentials are not configured yet.",
      }).eq("id", runId);
      return { success: true, skipped: true, account_id: accountId, reason: "aliexpress_adapter_not_configured" };
    }
    if (provider !== "json_feed" && provider !== "custom_api") {
      throw new Error("Unsupported supplier adapter.");
    }

    const config = (account.config && typeof account.config === "object" ? account.config : {}) as Record<string, unknown>;
    const endpoint = safeText(config.products_endpoint, 2048);
    const allowedHost = safeText(config.allowed_host, 253)?.toLowerCase();
    if (!endpoint || !allowedHost) throw new Error("Supplier feed endpoint and allowed_host must be configured.");
    const parsedUrl = new URL(endpoint);
    if (parsedUrl.protocol !== "https:" || parsedUrl.hostname.toLowerCase() !== allowedHost ||
        parsedUrl.username || parsedUrl.password || parsedUrl.port && parsedUrl.port !== "443") {
      throw new Error("Supplier endpoint must use HTTPS and match the exact approved allowed_host.");
    }

    const headers = new Headers({ "Accept": "application/json" });
    if (account.credential_secret_name) {
      const { data: secret, error: secretError } = await admin.rpc("marketplace_supplier_read_secret", {
        p_secret_name: String(account.credential_secret_name),
      });
      if (secretError || typeof secret !== "string" || !secret) throw new Error("Supplier credential is missing from Supabase Vault.");
      const headerName = safeText(config.auth_header_name, 80) ?? "Authorization";
      if (!/^[A-Za-z0-9-]+$/.test(headerName)) throw new Error("Invalid configured authentication header.");
      const scheme = safeText(config.auth_scheme, 30) ?? "Bearer";
      headers.set(headerName, scheme.toLowerCase() === "raw" ? secret : scheme + " " + secret);
    }

    const response = await fetch(endpoint, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(20000) });
    if (response.status >= 300 && response.status < 400) {
      throw new Error("Supplier feed redirects are blocked. Configure the final HTTPS feed URL directly.");
    }
    if (response.status === 401 || response.status === 403) {
      await admin.from("marketplace_supplier_accounts").update({
        connection_status: "reauth_required", last_error: "Supplier rejected the configured credentials.", updated_at: new Date().toISOString(),
      }).eq("id", accountId);
      throw new Error("Supplier authentication failed; reconnect credentials.");
    }
    if (!response.ok) throw new Error("Supplier feed returned HTTP " + response.status + ".");
    const raw = await response.text();
    if (new TextEncoder().encode(raw).length > 2_000_000) throw new Error("Supplier feed exceeds the 2 MB safety limit.");
    const payload = JSON.parse(raw);
    const itemsKey = safeText(config.items_key, 160);
    const items = itemsKey ? pathValue(payload, itemsKey) : payload;
    if (!Array.isArray(items)) throw new Error("Supplier feed must resolve to a JSON array.");

    const fieldMap = (config.field_map && typeof config.field_map === "object" ? config.field_map : {}) as Record<string, unknown>;
    const field = (row: unknown, key: string, fallback: string) => pathValue(row, safeText(fieldMap[key], 160) ?? fallback);
    for (const item of items.slice(0, 5000)) {
      seen++;
      const externalId = safeText(field(item, "id", "id"), 250);
      const title = safeText(field(item, "title", "title"), 500);
      if (!externalId || !title) { skipped++; errors++; continue; }
      const rawPrice = field(item, "price", "price");
      const price = rawPrice === null || rawPrice === undefined || rawPrice === "" ? null : Number(rawPrice);
      if (price !== null && (!Number.isFinite(price) || price < 0)) { skipped++; errors++; continue; }
      const rawStock = field(item, "stock", "stock");
      const stock = rawStock === null || rawStock === undefined || rawStock === "" ? null : Number(rawStock);
      if (stock !== null && (!Number.isSafeInteger(stock) || stock < 0)) { skipped++; errors++; continue; }
      const currency = (safeText(field(item, "currency", "currency"), 3) ?? String(account.currency_code)).toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) { skipped++; errors++; continue; }
      const variant = safeText(field(item, "variant_id", "variant_id"), 250) ?? "";
      const existingResult = await admin.from("marketplace_supplier_product_mappings")
        .select("id,mapping_status,source_unit_price,source_stock_quantity")
        .eq("supplier_account_id", accountId).eq("external_product_id", externalId)
        .eq("external_variant_id", variant).maybeSingle();
      if (existingResult.error) throw existingResult.error;
      const existing = existingResult.data;
      const changed = !!existing && (
        Number(existing.source_unit_price ?? -1) !== Number(price ?? -1) ||
        Number(existing.source_stock_quantity ?? -1) !== Number(stock ?? -1)
      );
      let mappingStatus = existing?.mapping_status ?? "new";
      if (existing && changed && mappingStatus === "linked") mappingStatus = "review_required";
      const record = {
        supplier_account_id: accountId,
        external_product_id: externalId,
        external_variant_id: variant,
        supplier_sku: safeText(field(item, "sku", "sku"), 160),
        source_url: safeText(field(item, "url", "url"), 2048),
        source_title: title,
        source_description: safeText(field(item, "description", "description"), 5000),
        source_category: safeText(field(item, "category", "category"), 200),
        source_image_urls: safeImages(field(item, "images", "images")),
        source_currency: currency,
        source_unit_price: price,
        source_stock_quantity: stock,
        source_stock_status: safeText(field(item, "stock_status", "stock_status"), 80),
        source_payload: { source: "json_feed", imported_at: new Date().toISOString() },
        mapping_status: mappingStatus,
        source_updated_at: new Date().toISOString(),
        last_synced_at: new Date().toISOString(),
        last_error: changed && mappingStatus === "review_required" ? "Supplier price or stock changed; review before updating the live listing." : null,
        updated_at: new Date().toISOString(),
      };
      const { error: upsertError } = await admin.from("marketplace_supplier_product_mappings")
        .upsert(record, { onConflict: "supplier_account_id,external_product_id,external_variant_id" });
      if (upsertError) { errors++; skipped++; continue; }
      if (existing) updated++; else created++;
    }

    const finishedAt = new Date().toISOString();
    const status = errors ? (created + updated ? "partial" : "failed") : "succeeded";
    await admin.from("marketplace_supplier_sync_runs").update({
      status, records_seen: seen, records_created: created, records_updated: updated,
      records_skipped: skipped, error_count: errors, finished_at: finishedAt,
      error_summary: errors ? "Some supplier records were invalid or could not be saved." : null,
    }).eq("id", runId);
    await admin.from("marketplace_supplier_accounts").update({
      connection_status: "active", last_synced_at: finishedAt, last_error: errors ? "Some supplier records need review." : null,
      next_sync_at: new Date(Date.now() + Number(account.sync_interval_minutes ?? 15) * 60000).toISOString(),
      updated_at: finishedAt,
    }).eq("id", accountId);
    return { success: errors === 0, account_id: accountId, status, records_seen: seen, records_created: created, records_updated: updated, records_skipped: skipped, errors };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Supplier sync failed.";
    await admin.from("marketplace_supplier_sync_runs").update({
      status: "failed", finished_at: new Date().toISOString(), error_count: Math.max(errors, 1), error_summary: message.slice(0, 1000),
    }).eq("id", runId);
    await admin.from("marketplace_supplier_accounts").update({
      last_error: message.slice(0, 1000), updated_at: new Date().toISOString(),
    }).eq("id", accountId);
    return { success: false, account_id: accountId, error: message };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ success: false, error: "Method not allowed." }, 405);
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return reply({ success: false, error: "Supplier engine is not configured." }, 503);
  const token = bearer(req);
  const cronSecret = req.headers.get("x-supplier-engine-secret") ?? "";

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 20000) return reply({ success: false, error: "Request too large." }, 413);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid body");
    body = parsed as Record<string, unknown>;
  } catch {
    return reply({ success: false, error: "Invalid JSON request." }, 400);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  try {
    const action = String(body.action ?? "health");
    let actorId: string | null = null;
    let internalCron = false;
    if (cronSecret) {
      const { data: expectedSecret, error: secretError } = await admin.rpc("marketplace_supplier_read_secret", {
        p_secret_name: "marketplace_supplier_engine_cron_secret",
      });
      if (secretError || typeof expectedSecret !== "string" || !constantTimeEqual(cronSecret, expectedSecret)) {
        return reply({ success: false, error: "Invalid internal scheduler credential." }, 401);
      }
      internalCron = true;
    } else {
      if (!token) return reply({ success: false, error: "Authentication required." }, 401);
      const { data: authData, error: authError } = await admin.auth.getUser(token);
      if (authError || !authData.user) return reply({ success: false, error: "Invalid or expired login session." }, 401);
      actorId = authData.user.id;
      if (action !== "apply_supplier" && action !== "retry_supplier_payment") {
        const { data: adminRow, error: adminError } = await admin.from("admin_users")
          .select("role,is_active").eq("user_id", actorId).eq("is_active", true).maybeSingle();
        if (adminError || !adminRow || !["ADMIN","SUPERADMIN","SUPER_ADMIN","admin","superadmin","super_admin"].includes(String(adminRow.role))) {
          return reply({ success: false, error: "Administrator access required." }, 403);
        }
      }
    }

    if (action === "apply_supplier") {
      if (internalCron || !actorId) return reply({ success: false, error: "A signed-in supplier account is required." }, 401);
      const supplierKind = String(body.supplier_kind ?? "");
      const businessName = safeText(body.business_name, 160);
      const countryCode = String(body.country_code ?? "").toUpperCase();
      const currencyCode = String(body.currency_code ?? "").toUpperCase();
      const integrationType = String(body.integration_type ?? "");
      const email = safeText(body.business_email, 254);
      const phone = safeText(body.contact_phone, 40);
      const website = safeText(body.website_url, 2048);
      const feedUrl = safeText(body.catalogue_feed_url, 2048);
      const registration = safeText(body.business_registration_ref, 160);
      const notes = safeText(body.notes, 2000);
      const categories = Array.isArray(body.product_categories)
        ? body.product_categories.slice(0, 20).map((x) => safeText(x, 80)).filter((x): x is string => !!x)
        : [];
      const skuEstimate = body.estimated_sku_count == null ? null : Number(body.estimated_sku_count);
      if (!["kenyan_supplier","international_supplier"].includes(supplierKind) ||
          !businessName || businessName.length < 2 ||
          !/^[A-Z]{2}$/.test(countryCode) || !/^[A-Z]{3}$/.test(currencyCode) ||
          !["manual","json_feed","aliexpress","custom_api"].includes(integrationType) ||
          (supplierKind === "kenyan_supplier" && countryCode !== "KE") ||
          (supplierKind === "international_supplier" && countryCode === "KE") ||
          (integrationType === "aliexpress" && supplierKind !== "international_supplier") ||
          (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ||
          !phone || !/^(?:\+?254|0)?[17]\d{8}$/.test(phone.replace(/[\s()-]/g, "")) ||
          (skuEstimate !== null && (!Number.isSafeInteger(skuEstimate) || skuEstimate < 0))) {
        return reply({ success: false, error: "Supplier application details are invalid." }, 400);
      }
      const validateHttpsUrl = (value: string | null) => {
        if (!value) return true;
        try {
          const u = new URL(value);
          return u.protocol === "https:" && !u.username && !u.password && (!u.port || u.port === "443");
        } catch { return false; }
      };
      if (!validateHttpsUrl(website) || !validateHttpsUrl(feedUrl) || (integrationType === "json_feed" && !feedUrl)) {
        return reply({ success: false, error: "Website and catalogue feed URLs must be valid HTTPS URLs; JSON feed applications must include a feed URL." }, 400);
      }
      const { data: pending, error: pendingError } = await admin.from("marketplace_supplier_applications")
        .select("id").eq("applicant_user_id", actorId).in("application_status", ["pending","under_review","awaiting_payment","failed_payment"]).limit(1);
      if (pendingError) throw pendingError;
      if (pending?.length) return reply({ success: false, error: "You already have a supplier application awaiting review.", application_id: pending[0].id }, 409);
      const { data, error } = await admin.from("marketplace_supplier_applications").insert({
        applicant_user_id: actorId, supplier_kind: supplierKind, business_name: businessName,
        country_code: countryCode, currency_code: currencyCode, integration_type: integrationType,
        business_email: email, contact_phone: phone, website_url: website, catalogue_feed_url: feedUrl,
        business_registration_ref: registration, product_categories: categories,
        estimated_sku_count: skuEstimate, notes,
        application_status: "awaiting_payment",
        setup_fee_amount: 2500,
        setup_fee_currency: "KES",
        setup_payment_status: "awaiting_payment",
      }).select("id,supplier_kind,business_name,country_code,currency_code,integration_type,application_status,setup_fee_amount,setup_fee_currency,setup_payment_status,created_at").single();
      if (error) throw error;
      const stkResponse = await fetch("https://mei-one-backend.onrender.com/api/suppliers/setup-payment", {
        method: "POST",
        headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ application_id: data.id, phone_number: phone }),
        signal: AbortSignal.timeout(25000),
      });
      const stkPayload = await stkResponse.json().catch(() => ({}));
      if (!stkResponse.ok || stkPayload.success !== true) {
        const paymentError = safeText(stkPayload.detail ?? stkPayload.error, 300);
        console.error("Supplier application saved but Python backend setup STK was not confirmed as sent", data.id, paymentError);
        return reply({ success: false, application: data, application_id: data.id, payment_required: true,
          error: paymentError ?? "Application saved, but M-Pesa setup payment could not be started.", retry_required: true }, 502);
      }
      return reply({ success: true, application: data, application_id: data.id, payment: stkPayload,
        message: "Supplier application received. Python backend sent the M-Pesa STK prompt; automatic approval follows verified successful payment." }, 201);
    }

    if (action === "retry_supplier_payment") {
      if (internalCron || !actorId) return reply({ success: false, error: "A signed-in supplier account is required." }, 401);
      const suppliedId = safeText(body.application_id ?? body.applicationId ?? body.supplier_application_id ?? body.supplierApplicationId ?? body.id, 64);
      let app: Record<string, unknown> | null = null;
      if (suppliedId) {
        const { data, error } = await admin.from("marketplace_supplier_applications")
          .select("id,applicant_user_id,application_status,setup_payment_status,contact_phone")
          .eq("id", suppliedId).eq("applicant_user_id", actorId).maybeSingle();
        if (error) throw error;
        app = data as Record<string, unknown> | null;
      } else {
        const { data, error } = await admin.from("marketplace_supplier_applications")
          .select("id,applicant_user_id,application_status,setup_payment_status,contact_phone")
          .eq("applicant_user_id", actorId).in("application_status", ["awaiting_payment","failed_payment"])
          .in("setup_payment_status", ["awaiting_payment","failed"]).order("created_at", { ascending: false }).limit(2);
        if (error) throw error;
        if (data?.length === 1) app = data[0] as Record<string, unknown>;
        else if ((data?.length ?? 0) > 1) return reply({ success: false, error: "More than one supplier application needs payment. Open the correct application and retry using its reference." }, 409);
      }
      if (!app || !["awaiting_payment","failed_payment"].includes(String(app.application_status)) ||
          !["awaiting_payment","failed"].includes(String(app.setup_payment_status))) {
        return reply({ success: false, error: "No eligible unpaid supplier application was found for this account. Refresh Seller Centre and check the application status." }, 409);
      }
      const phone = safeText(body.contact_phone ?? body.phone_number ?? body.phone, 40) ?? safeText(app.contact_phone, 40);
      const normalizedPhone = phone?.replace(/[\s()-]/g, "").replace(/^\+/, "") ?? "";
      if (!/^(?:254[17]\d{8}|0[17]\d{8}|[17]\d{8})$/.test(normalizedPhone)) {
      }
      console.log("Supplier payment retry accepted", { application_id: app.id, phone_suffix: phone.replace(/\\D/g, "").slice(-3) });
      const stkResponse = await fetch("https://mei-one-backend.onrender.com/api/suppliers/setup-payment", {
        method: "POST",
        headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ application_id: app.id, phone_number: normalizedPhone }),
        signal: AbortSignal.timeout(25000),
      });
      const stkPayload = await stkResponse.json().catch(() => ({}));
      if (!stkResponse.ok || stkPayload.success !== true) {
        const paymentError = safeText(stkPayload.detail ?? stkPayload.error, 300);
        console.error("Supplier payment retry via Python backend failed", { application_id: app.id, status: stkResponse.status, error: paymentError });
        return reply({ success: false, application_id: app.id, retry_required: true,
          error: paymentError ?? "Supplier setup payment could not be started." }, 502);
      }
      return reply({ success: true, application_id: app.id, payment: stkPayload,
        message: "Supplier setup M-Pesa prompt sent by the Python backend. Automatic approval follows verified payment." });
    }

    if (internalCron && action !== "run_due" && action !== "health") {
      return reply({ success: false, error: "Internal scheduler may only run due supplier syncs." }, 403);
    }
    if (action === "health") {
      const [accounts, due, mappings, dispatches] = await Promise.all([
        admin.from("marketplace_supplier_accounts").select("id", { count: "exact", head: true }),
        admin.from("marketplace_supplier_accounts").select("id", { count: "exact", head: true }).eq("auto_sync_enabled", true).eq("connection_status", "active").eq("approval_status", "approved"),
        admin.from("marketplace_supplier_product_mappings").select("id", { count: "exact", head: true }),
        admin.from("marketplace_supplier_order_dispatches").select("id", { count: "exact", head: true }).eq("dispatch_status", "awaiting_approval"),
      ]);
      return reply({ success: true, engine: "marketplace-supplier-engine", version: "1.0.0", accounts: accounts.count ?? 0, sync_enabled_accounts: due.count ?? 0, mapped_products: mappings.count ?? 0, dispatches_awaiting_approval: dispatches.count ?? 0 });
    }

    if (action === "create_account") {
      if (internalCron) return reply({ success: false, error: "Administrator access required." }, 403);
      const supplierKind = String(body.supplier_kind ?? "");
      const providerCode = String(body.provider_code ?? "");
      const displayName = safeText(body.display_name, 160);
      const countryCode = String(body.country_code ?? "").toUpperCase();
      const currencyCode = String(body.currency_code ?? "").toUpperCase();
      const shopId = safeText(body.marketplace_shop_id, 64);
      const connectionMode = String(body.connection_mode ?? (providerCode === "local_shop" ? "manual" : "api"));
      const config = body.config && typeof body.config === "object" && !Array.isArray(body.config) ? body.config : {};
      if (!["local_shop","kenyan_supplier","international_supplier"].includes(supplierKind) ||
          !["local_shop","manual","json_feed","aliexpress","custom_api"].includes(providerCode) ||
          !displayName || !/^[A-Z]{2}$/.test(countryCode) || !/^[A-Z]{3}$/.test(currencyCode) ||
          !["manual","api","feed","csv","webhook"].includes(connectionMode) || containsSecretKeys(config)) {
        return reply({ success: false, error: "Supplier account details are invalid. Store credentials separately in Vault." }, 400);
      }
      if ((supplierKind === "local_shop") !== (providerCode === "local_shop") || (supplierKind === "local_shop" && !shopId)) {
        return reply({ success: false, error: "Local shops must link to an existing marketplace shop; external suppliers must use an external provider adapter." }, 400);
      }
      let initialStatus = "pending";
      let initialApproval = "pending";
      if (supplierKind === "local_shop") {
        const { data: shop, error: shopError } = await admin.from("marketplace_shops")
          .select("id,status,shop_name").eq("id", shopId).maybeSingle();
        if (shopError) throw shopError;
        if (!shop || shop.status !== "approved") return reply({ success: false, error: "Only an approved MEI One shop can be connected as a local supplier." }, 409);
        const { data: existing, error: existingError } = await admin.from("marketplace_supplier_accounts")
          .select("id,supplier_kind,provider_code,display_name,country_code,currency_code,connection_status,approval_status,auto_sync_enabled")
          .eq("marketplace_shop_id", shopId).eq("supplier_kind", "local_shop").maybeSingle();
        if (existingError) throw existingError;
        if (existing) return reply({ success: true, account: existing, already_onboarded: true, message: "This approved shop is already registered as a local supplier." });
        initialStatus = "active";
        initialApproval = "approved";
      }
      const { data, error } = await admin.from("marketplace_supplier_accounts").insert({
        supplier_kind: supplierKind, provider_code: providerCode, display_name: displayName,
        marketplace_shop_id: shopId, country_code: countryCode, currency_code: currencyCode,
        connection_mode: connectionMode, connection_status: initialStatus,
        approval_status: initialApproval, config, created_by: actorId,
        auto_sync_enabled: false, order_requires_approval: true,
      }).select("id,supplier_kind,provider_code,display_name,country_code,currency_code,connection_status,approval_status,auto_sync_enabled").single();
      if (error) throw error;
      return reply({ success: true, account: data, message: "Supplier account created. External connections remain inactive until approved and configured." }, 201);
    }

    if (action === "save_credential") {
      if (internalCron) return reply({ success: false, error: "Administrator access required." }, 403);
      const secretName = safeText(body.secret_name, 120);
      const secretValue = typeof body.secret_value === "string" ? body.secret_value : "";
      if (!secretName || !/^marketplace_supplier_[a-z0-9_]{3,100}$/.test(secretName) || secretValue.length < 12 || secretValue.length > 4096) {
        return reply({ success: false, error: "A valid versioned secret name and credential are required." }, 400);
      }
      const { data: secretId, error: secretError } = await admin.rpc("marketplace_supplier_store_secret", {
        p_secret_name: secretName, p_secret_value: secretValue,
      });
      if (secretError) throw secretError;
      const accountId = safeText(body.supplier_account_id, 64);
      if (accountId) {
        const { error: accountError } = await admin.from("marketplace_supplier_accounts")
          .update({ credential_secret_name: secretName, updated_at: new Date().toISOString() }).eq("id", accountId);
        if (accountError) throw accountError;
      }
      return reply({ success: true, secret_name: secretName, secret_id: secretId, message: "Credential stored in Supabase Vault. The secret value is never returned." }, 201);
    }

    if (action === "update_account") {
      if (internalCron) return reply({ success: false, error: "Administrator access required." }, 403);
      const accountId = safeText(body.supplier_account_id, 64);
      if (!accountId) return reply({ success: false, error: "supplier_account_id is required." }, 400);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.approval_status !== undefined) {
        if (!["pending","approved","suspended"].includes(String(body.approval_status))) return reply({ success: false, error: "Invalid approval_status." }, 400);
        patch.approval_status = body.approval_status;
      }
      if (body.connection_status !== undefined) {
        if (!["pending","active","paused","error","reauth_required"].includes(String(body.connection_status))) return reply({ success: false, error: "Invalid connection_status." }, 400);
        patch.connection_status = body.connection_status;
      }
      if (body.auto_sync_enabled !== undefined) patch.auto_sync_enabled = body.auto_sync_enabled === true;
      if (body.sync_interval_minutes !== undefined) {
        const interval = Number(body.sync_interval_minutes);
        if (!Number.isInteger(interval) || interval < 5 || interval > 1440) return reply({ success: false, error: "sync_interval_minutes must be between 5 and 1440." }, 400);
        patch.sync_interval_minutes = interval;
      }
      if (body.config !== undefined) {
        if (!body.config || typeof body.config !== "object" || Array.isArray(body.config) || containsSecretKeys(body.config)) {
          return reply({ success: false, error: "Invalid supplier config. Credentials must be stored separately in Vault." }, 400);
        }
        patch.config = body.config;
      }
      if (body.credential_secret_name !== undefined) {
        const secretName = safeText(body.credential_secret_name, 120);
        if (!secretName || !/^marketplace_supplier_[a-z0-9_]{3,100}$/.test(secretName)) return reply({ success: false, error: "Invalid credential secret name." }, 400);
        const { data: secretValue, error: secretError } = await admin.rpc("marketplace_supplier_read_secret", { p_secret_name: secretName });
        if (secretError || typeof secretValue !== "string" || !secretValue) return reply({ success: false, error: "Credential secret was not found in Vault." }, 404);
        patch.credential_secret_name = secretName;
      }
      if (patch.auto_sync_enabled === true && (patch.approval_status !== "approved" || patch.connection_status !== "active")) {
        const { data: current } = await admin.from("marketplace_supplier_accounts").select("approval_status,connection_status").eq("id", accountId).single();
        if ((patch.approval_status ?? current?.approval_status) !== "approved" || (patch.connection_status ?? current?.connection_status) !== "active") {
          return reply({ success: false, error: "Approve and activate the supplier before enabling automatic sync." }, 409);
        }
      }
      const { data, error } = await admin.from("marketplace_supplier_accounts").update(patch)
        .eq("id", accountId).select("id,display_name,connection_status,approval_status,auto_sync_enabled,sync_interval_minutes,next_sync_at").single();
      if (error) throw error;
      return reply({ success: true, account: data });
    }

    if (action === "list_product_mappings") {
      const { data: mappings, error: mappingError } = await admin.from("marketplace_supplier_product_mappings")
        .select("id,supplier_account_id,marketplace_product_id,external_product_id,external_variant_id,supplier_sku,source_url,source_title,source_description,source_category,source_currency,source_unit_price,source_stock_quantity,source_stock_status,mapping_status,source_updated_at,last_synced_at,last_error,created_at")
        .order("created_at", { ascending: false }).limit(500);
      if (mappingError) throw mappingError;
      const accountIds = [...new Set((mappings ?? []).map((x: Record<string, unknown>) => String(x.supplier_account_id)))];
      const productIds = [...new Set((mappings ?? []).map((x: Record<string, unknown>) => x.marketplace_product_id ? String(x.marketplace_product_id) : "").filter(Boolean))];
      const [accountResult, productResult] = await Promise.all([
        accountIds.length
          ? admin.from("marketplace_supplier_accounts").select("id,display_name,supplier_kind,provider_code,approval_status,connection_status,currency_code").in("id", accountIds)
          : Promise.resolve({ data: [], error: null }),
        productIds.length
          ? admin.from("marketplace_products").select("id,product_name,product_status,retail_price,shop_id").in("id", productIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (accountResult.error) throw accountResult.error;
      if (productResult.error) throw productResult.error;
      const accountsById = new Map((accountResult.data ?? []).map((x: Record<string, unknown>) => [String(x.id), x]));
      const productsById = new Map((productResult.data ?? []).map((x: Record<string, unknown>) => [String(x.id), x]));
      return reply({
        success: true,
        mappings: (mappings ?? []).map((x: Record<string, unknown>) => ({
          ...x,
          supplier_account: accountsById.get(String(x.supplier_account_id)) ?? null,
          marketplace_product: x.marketplace_product_id ? productsById.get(String(x.marketplace_product_id)) ?? null : null,
        })),
      });
    }

    if (action === "create_manual_mapping") {
      if (internalCron) return reply({ success: false, error: "Administrator access required." }, 403);
      const accountId = safeText(body.supplier_account_id, 64);
      const externalId = safeText(body.external_product_id, 250);
      const title = safeText(body.source_title, 500);
      const variant = safeText(body.external_variant_id, 250) ?? "";
      if (!accountId || !externalId || !title) {
        return reply({ success: false, error: "supplier_account_id, external_product_id and source_title are required." }, 400);
      }

      const { data: account, error: accountError } = await admin.from("marketplace_supplier_accounts")
        .select("id,supplier_kind,approval_status,connection_status,currency_code")
        .eq("id", accountId).maybeSingle();
      if (accountError) throw accountError;
      if (!account) return reply({ success: false, error: "Supplier account not found." }, 404);
      if (account.supplier_kind === "local_shop") {
        return reply({ success: false, error: "Local shops use their existing MEI One product catalogue; external supplier mappings are for Kenyan and international suppliers." }, 409);
      }
      if (account.approval_status !== "approved" || account.connection_status !== "active") {
        return reply({ success: false, error: "Supplier account must be approved and active before product mapping." }, 409);
      }

      const currency = String(body.source_currency ?? account.currency_code ?? "").toUpperCase();
      const rawPrice = body.source_unit_price;
      const rawStock = body.source_stock_quantity;
      const price = rawPrice === null || rawPrice === undefined || rawPrice === "" ? null : Number(rawPrice);
      const stock = rawStock === null || rawStock === undefined || rawStock === "" ? null : Number(rawStock);
      const sourceUrl = safeText(body.source_url, 2048);
      if (!/^[A-Z]{3}$/.test(currency) ||
          (price !== null && (!Number.isFinite(price) || price < 0)) ||
          (stock !== null && (!Number.isSafeInteger(stock) || stock < 0))) {
        return reply({ success: false, error: "Currency, source price or source stock quantity is invalid." }, 400);
      }
      if (sourceUrl) {
        try {
          const parsedUrl = new URL(sourceUrl);
          if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password || (parsedUrl.port && parsedUrl.port !== "443")) {
            return reply({ success: false, error: "Supplier product URL must be a valid HTTPS URL." }, 400);
          }
        } catch {
          return reply({ success: false, error: "Supplier product URL must be a valid HTTPS URL." }, 400);
        }
      }

      const { data: existing, error: existingError } = await admin.from("marketplace_supplier_product_mappings")
        .select("id").eq("supplier_account_id", accountId)
        .eq("external_product_id", externalId).eq("external_variant_id", variant).maybeSingle();
      if (existingError) throw existingError;
      if (existing) return reply({ success: false, error: "This supplier product and variant are already registered. Refresh the mapping list." }, 409);

      const { data: mapping, error } = await admin.from("marketplace_supplier_product_mappings").insert({
        supplier_account_id: accountId,
        external_product_id: externalId,
        external_variant_id: variant,
        supplier_sku: safeText(body.supplier_sku, 160),
        source_url: sourceUrl,
        source_title: title,
        source_description: safeText(body.source_description, 5000),
        source_category: safeText(body.source_category, 200),
        source_image_urls: safeImages(body.source_image_urls),
        source_currency: currency,
        source_unit_price: price,
        source_stock_quantity: stock,
        source_stock_status: safeText(body.source_stock_status, 80),
        mapping_status: "new",
        source_payload: { source: "manual_admin_entry", created_by: actorId },
        source_updated_at: new Date().toISOString(),
      }).select("id,supplier_account_id,external_product_id,external_variant_id,source_title,source_currency,source_unit_price,source_stock_quantity,mapping_status,created_at").single();
      if (error) throw error;
      return reply({ success: true, mapping, message: "Supplier product recorded for review. It is not linked to the live catalogue yet." }, 201);
    }

    if (action === "link_product") {
      if (internalCron) return reply({ success: false, error: "Administrator access required." }, 403);
      const mappingId = safeText(body.mapping_id, 64);
      const productId = safeText(body.marketplace_product_id, 64);
      if (!mappingId || !productId) return reply({ success: false, error: "mapping_id and marketplace_product_id are required." }, 400);
      const { data: mapping, error: mappingError } = await admin.from("marketplace_supplier_product_mappings")
        .select("id,supplier_account_id").eq("id", mappingId).single();
      if (mappingError) throw mappingError;
      const { data: account, error: accountError } = await admin.from("marketplace_supplier_accounts")
        .select("supplier_kind,marketplace_shop_id").eq("id", mapping.supplier_account_id).single();
      if (accountError) throw accountError;
      const { data: product, error: productError } = await admin.from("marketplace_products")
        .select("id,shop_id").eq("id", productId).single();
      if (productError) throw productError;
      if (account.supplier_kind === "local_shop" && account.marketplace_shop_id !== product.shop_id) {
        return reply({ success: false, error: "A local supplier mapping can only link to a product from its own shop." }, 403);
      }
      const { data, error } = await admin.from("marketplace_supplier_product_mappings")
        .update({ marketplace_product_id: productId, mapping_status: "linked", last_error: null, updated_at: new Date().toISOString() })
        .eq("id", mappingId).select("id,marketplace_product_id,mapping_status").single();
      if (error) throw error;
      return reply({ success: true, mapping: data, message: "Product mapping approved and linked." });
    }

    if (action === "list_local_shops") {
      const { data: shops, error: shopsError } = await admin.from("marketplace_shops")
        .select("id,shop_name,shop_type,category,county,town,phone,mpesa_phone,email,status,created_at")
        .order("created_at", { ascending: false }).limit(250);
      if (shopsError) throw shopsError;
      const shopIds = (shops ?? []).map((s: Record<string, unknown>) => String(s.id));
      const { data: linked, error: linkedError } = shopIds.length
        ? await admin.from("marketplace_supplier_accounts")
            .select("id,marketplace_shop_id,connection_status,approval_status,auto_sync_enabled,last_synced_at")
            .in("marketplace_shop_id", shopIds).eq("supplier_kind", "local_shop")
        : { data: [], error: null };
      if (linkedError) throw linkedError;
      const byShop = new Map((linked ?? []).map((a: Record<string, unknown>) => [String(a.marketplace_shop_id), a]));
      return reply({ success: true, shops: (shops ?? []).map((s: Record<string, unknown>) => ({
        ...s, supplier_account: byShop.get(String(s.id)) ?? null,
      })) });
    }

    if (action === "provision_approved_local_shops") {
      const { data: shops, error: shopsError } = await admin.from("marketplace_shops")
        .select("id,shop_name,owner_user_id").eq("status", "approved").limit(500);
      if (shopsError) throw shopsError;
      let created = 0, existing = 0;
      for (const shop of shops ?? []) {
        const { data: current, error: currentError } = await admin.from("marketplace_supplier_accounts")
          .select("id").eq("marketplace_shop_id", shop.id).eq("supplier_kind", "local_shop").maybeSingle();
        if (currentError) throw currentError;
        if (current) { existing++; continue; }
        const { error: insertError } = await admin.from("marketplace_supplier_accounts").insert({
          supplier_kind: "local_shop", provider_code: "local_shop",
          display_name: shop.shop_name, marketplace_shop_id: shop.id,
          country_code: "KE", currency_code: "KES", connection_mode: "manual",
          connection_status: "active", approval_status: "approved",
          auto_sync_enabled: false, order_requires_approval: true, created_by: shop.owner_user_id,
        });
        if (insertError) throw insertError;
        created++;
      }
      return reply({ success: true, approved_shops: shops?.length ?? 0, created, already_onboarded: existing });
    }

    if (action === "list_supplier_applications") {
      const status = safeText(body.application_status, 30);
      let query = admin.from("marketplace_supplier_applications")
        .select("id,applicant_user_id,supplier_kind,business_name,country_code,currency_code,business_email,contact_phone,website_url,integration_type,catalogue_feed_url,business_registration_ref,product_categories,estimated_sku_count,notes,application_status,reviewed_at,review_notes,created_supplier_account_id,created_at")
        .order("created_at", { ascending: false }).limit(200);
      if (status && ["pending","under_review","approved","rejected"].includes(status)) query = query.eq("application_status", status);
      const { data, error } = await query;
      if (error) throw error;
      return reply({ success: true, applications: data ?? [] });
    }

    if (action === "review_supplier_application") {
      const applicationId = safeText(body.application_id, 64);
      const decision = String(body.decision ?? "");
      if (!applicationId || !["approved","rejected"].includes(decision)) {
        return reply({ success: false, error: "application_id and an approved/rejected decision are required." }, 400);
      }
      const { data, error } = await admin.rpc("marketplace_supplier_review_application", {
        p_application_id: applicationId, p_decision: decision,
        p_admin_user_id: actorId, p_review_notes: safeText(body.review_notes, 2000),
      });
      if (error) throw error;
      return reply(data);
    }

    if (action === "list_accounts") {
      const { data, error } = await admin.from("marketplace_supplier_accounts")
        .select("id,supplier_kind,provider_code,display_name,marketplace_shop_id,country_code,currency_code,connection_mode,connection_status,approval_status,sync_interval_minutes,auto_sync_enabled,order_requires_approval,last_synced_at,next_sync_at,last_error,created_at")
        .order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      return reply({ success: true, accounts: data ?? [] });
    }

    if (action === "sync_account") {
      const id = safeText(body.supplier_account_id, 64);
      if (!id) return reply({ success: false, error: "supplier_account_id is required." }, 400);
      const { data: account, error } = await admin.from("marketplace_supplier_accounts").select("*").eq("id", id).maybeSingle();
      if (error) throw error;
      if (!account) return reply({ success: false, error: "Supplier account not found." }, 404);
      return reply(await syncAccount(admin, account as Record<string, unknown>));
    }

    if (action === "run_due") {
      const { data: dueAccounts, error } = await admin.rpc("marketplace_supplier_claim_due_accounts", { p_limit: 20 });
      if (error) throw error;
      const results = [];
      for (const account of (dueAccounts ?? []) as Record<string, unknown>[]) results.push(await syncAccount(admin, account));
      return reply({ success: true, claimed: results.length, results });
    }

    if (action === "prepare_dispatch") {
      const orderId = safeText(body.order_id, 64);
      const supplierAccountId = safeText(body.supplier_account_id, 64);
      if (!orderId || !supplierAccountId) return reply({ success: false, error: "order_id and supplier_account_id are required." }, 400);
      const { data: order, error: orderError } = await admin.from("marketplace_orders")
        .select("id,order_number,shop_id,customer_user_id,order_status,payment_status,total_amount,currency,delivery_address,delivery_phone,customer_notes")
        .eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order || order.payment_status !== "paid") return reply({ success: false, error: "Only paid marketplace orders can be prepared for supplier dispatch." }, 409);
      const { data: account, error: accountError } = await admin.from("marketplace_supplier_accounts")
        .select("id,supplier_kind,provider_code,marketplace_shop_id,approval_status,connection_status,order_requires_approval")
        .eq("id", supplierAccountId).maybeSingle();
      if (accountError) throw accountError;
      if (!account || account.approval_status !== "approved" || account.connection_status !== "active") return reply({ success: false, error: "Supplier account is not approved and active." }, 409);
      if (account.supplier_kind === "local_shop" && account.marketplace_shop_id !== order.shop_id) return reply({ success: false, error: "Local supplier does not own this marketplace order." }, 403);
      const { data: items, error: itemError } = await admin.from("marketplace_order_items")
        .select("id,product_id,product_name,quantity,unit_price,line_total")
        .eq("order_id", orderId);
      if (itemError) throw itemError;
      if (!items?.length) return reply({ success: false, error: "Order has no line items." }, 409);
      const dispatchItems = [];
      for (const item of items) {
        let mapping: Record<string, unknown> | null = null;
        if (account.supplier_kind !== "local_shop") {
          const { data } = await admin.from("marketplace_supplier_product_mappings")
            .select("id,external_product_id,external_variant_id,supplier_sku,source_unit_price,source_currency")
            .eq("supplier_account_id", supplierAccountId).eq("marketplace_product_id", item.product_id)
            .eq("mapping_status", "linked").maybeSingle();
          mapping = data as Record<string, unknown> | null;
          if (!mapping) return reply({ success: false, error: "Every order item must have an approved linked supplier product mapping.", product_id: item.product_id }, 409);
        }
        dispatchItems.push({
          order_item_id: item.id,
          supplier_product_mapping_id: mapping?.id ?? null,
          external_product_id: String(mapping?.external_product_id ?? item.product_id),
          external_variant_id: String(mapping?.external_variant_id ?? ""),
          supplier_sku: mapping?.supplier_sku ?? null,
          quantity: item.quantity,
          source_unit_price: mapping?.source_unit_price ?? null,
          source_currency: String(mapping?.source_currency ?? "KES"),
        });
      }
      const { data: dispatch, error: dispatchError } = await admin.from("marketplace_supplier_order_dispatches")
        .upsert({
          order_id: orderId, supplier_account_id: supplierAccountId,
          dispatch_status: "awaiting_approval", approval_required: true,
          request_snapshot: { order_number: order.order_number, currency: order.currency, total_amount: order.total_amount, delivery_address: order.delivery_address, delivery_phone: order.delivery_phone, customer_notes: order.customer_notes, items: dispatchItems },
          updated_at: new Date().toISOString(),
        }, { onConflict: "order_id,supplier_account_id", ignoreDuplicates: true })
        .select("id,dispatch_status,approval_required").maybeSingle();
      if (dispatchError) throw dispatchError;
      let dispatchRow = dispatch;
      if (!dispatchRow) {
        const existing = await admin.from("marketplace_supplier_order_dispatches").select("id,dispatch_status,approval_required")
          .eq("order_id", orderId).eq("supplier_account_id", supplierAccountId).single();
        if (existing.error) throw existing.error;
        dispatchRow = existing.data;
      }
      const rows = dispatchItems.map((x) => ({ ...x, dispatch_id: dispatchRow.id }));
      const { error: lineError } = await admin.from("marketplace_supplier_order_items")
        .upsert(rows, { onConflict: "dispatch_id,order_item_id", ignoreDuplicates: true });
      if (lineError) throw lineError;
      return reply({ success: true, dispatch: dispatchRow, message: "Dispatch prepared and held for administrator approval. No supplier order has been placed." }, 201);
    }

    if (action === "list_dispatches") {
      const status = safeText(body.dispatch_status, 40);
      const allowedStatuses = ["awaiting_approval","approved","rejected","accepted","submitted","failed","cancelled"];
      if (status && !allowedStatuses.includes(status)) {
        return reply({ success: false, error: "Invalid dispatch_status filter." }, 400);
      }
      let query = admin.from("marketplace_supplier_order_dispatches")
        .select("id,order_id,supplier_account_id,dispatch_status,approval_required,request_snapshot,response_snapshot,external_order_ref,idempotency_key,approved_by,approved_at,submitted_at,last_error,created_at,updated_at")
        .order("created_at", { ascending: false }).limit(200);
      if (status) query = query.eq("dispatch_status", status);
      const { data: dispatches, error: dispatchError } = await query;
      if (dispatchError) throw dispatchError;
      const orderIds = [...new Set((dispatches ?? []).map((x: Record<string, unknown>) => String(x.order_id)))];
      const accountIds = [...new Set((dispatches ?? []).map((x: Record<string, unknown>) => String(x.supplier_account_id)))];
      const [ordersResult, accountsResult] = await Promise.all([
        orderIds.length
          ? admin.from("marketplace_orders").select("id,order_number,order_status,payment_status,total_amount,currency,delivery_address,delivery_phone,created_at").in("id", orderIds)
          : Promise.resolve({ data: [], error: null }),
        accountIds.length
          ? admin.from("marketplace_supplier_accounts").select("id,display_name,supplier_kind,provider_code,country_code,currency_code,approval_status,connection_status").in("id", accountIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (ordersResult.error) throw ordersResult.error;
      if (accountsResult.error) throw accountsResult.error;
      const ordersById = new Map((ordersResult.data ?? []).map((x: Record<string, unknown>) => [String(x.id), x]));
      const accountsById = new Map((accountsResult.data ?? []).map((x: Record<string, unknown>) => [String(x.id), x]));
      const dispatchIds = (dispatches ?? []).map((x: Record<string, unknown>) => String(x.id));
      const { data: itemRows, error: itemError } = dispatchIds.length
        ? await admin.from("marketplace_supplier_order_items").select("dispatch_id,id,quantity,source_currency,source_unit_price").in("dispatch_id", dispatchIds)
        : { data: [], error: null };
      if (itemError) throw itemError;
      const itemCounts = new Map<string, number>();
      for (const item of itemRows ?? []) {
        const key = String((item as Record<string, unknown>).dispatch_id);
        itemCounts.set(key, (itemCounts.get(key) ?? 0) + 1);
      }
      return reply({
        success: true,
        dispatches: (dispatches ?? []).map((x: Record<string, unknown>) => ({
          ...x,
          order: ordersById.get(String(x.order_id)) ?? null,
          supplier_account: accountsById.get(String(x.supplier_account_id)) ?? null,
          item_count: itemCounts.get(String(x.id)) ?? 0,
        })),
      });
    }

    if (action === "approve_dispatch" || action === "reject_dispatch") {
      const dispatchId = safeText(body.dispatch_id, 64);
      if (!dispatchId) return reply({ success: false, error: "dispatch_id is required." }, 400);
      const { data: dispatch, error } = await admin.from("marketplace_supplier_order_dispatches")
        .select("id,order_id,dispatch_status,approval_required").eq("id", dispatchId).maybeSingle();
      if (error) throw error;
      if (!dispatch) return reply({ success: false, error: "Supplier dispatch not found." }, 404);
      if (dispatch.dispatch_status !== "awaiting_approval") return reply({ success: false, error: "Only dispatches awaiting approval can be approved or rejected." }, 409);
      const { data: order } = await admin.from("marketplace_orders").select("payment_status").eq("id", dispatch.order_id).single();
      if (action === "approve_dispatch" && order?.payment_status !== "paid") return reply({ success: false, error: "Order payment must be verified before approval." }, 409);
      const approved = action === "approve_dispatch";
      const { data: changed, error: updateError } = await admin.from("marketplace_supplier_order_dispatches")
        .update({
          dispatch_status: approved ? "approved" : "rejected",
          approved_by: approved ? actorId : null,
          approved_at: approved ? new Date().toISOString() : null,
          updated_at: new Date().toISOString(),
        }).eq("id", dispatchId).eq("dispatch_status", "awaiting_approval")
        .select("id,dispatch_status,approved_by,approved_at").single();
      if (updateError) throw updateError;
      return reply({ success: true, dispatch: changed, message: approved ? "Approved. Supplier submission remains a separate authorised step." : "Dispatch rejected." });
    }

    if (action === "submit_approved_dispatch") {
      if (internalCron) return reply({ success: false, error: "Administrator access required." }, 403);
      const dispatchId = safeText(body.dispatch_id, 64);
      if (!dispatchId) return reply({ success: false, error: "dispatch_id is required." }, 400);
      const { data: dispatch, error: dispatchError } = await admin.from("marketplace_supplier_order_dispatches")
        .select("id,order_id,supplier_account_id,dispatch_status,idempotency_key,request_snapshot")
        .eq("id", dispatchId).maybeSingle();
      if (dispatchError) throw dispatchError;
      if (!dispatch || dispatch.dispatch_status !== "approved") return reply({ success: false, error: "Only an explicitly approved supplier dispatch can be submitted." }, 409);
      const { data: order } = await admin.from("marketplace_orders").select("payment_status").eq("id", dispatch.order_id).single();
      if (order?.payment_status !== "paid") return reply({ success: false, error: "Marketplace payment must remain verified before supplier submission." }, 409);
      const { data: account, error: accountError } = await admin.from("marketplace_supplier_accounts")
        .select("id,supplier_kind,provider_code,connection_status,approval_status,credential_secret_name,config")
        .eq("id", dispatch.supplier_account_id).single();
      if (accountError) throw accountError;
      if (account.approval_status !== "approved" || account.connection_status !== "active") return reply({ success: false, error: "Supplier account is not active and approved." }, 409);
      if (account.supplier_kind === "local_shop") {
        const { data: changed, error: updateError } = await admin.from("marketplace_supplier_order_dispatches")
          .update({ dispatch_status: "accepted", submitted_at: new Date().toISOString(), response_snapshot: { route: "native_mei_seller_portal", accepted_at: new Date().toISOString() }, updated_at: new Date().toISOString() })
          .eq("id", dispatchId).eq("dispatch_status", "approved").select("id,dispatch_status,submitted_at").single();
        if (updateError) throw updateError;
        return reply({ success: true, dispatch: changed, message: "Order handed to the connected local MEI One shop. No external payment was made." });
      }
      if (account.provider_code === "aliexpress") return reply({ success: false, code: "ALIEXPRESS_ADAPTER_NOT_CONFIGURED", error: "AliExpress Open Platform credentials and its provider-specific order adapter must be configured before submission." }, 409);
      const config = (account.config && typeof account.config === "object" ? account.config : {}) as Record<string, unknown>;
      const endpoint = safeText(config.orders_endpoint, 2048);
      const allowedHost = safeText(config.allowed_host, 253)?.toLowerCase();
      if (!endpoint || !allowedHost || !account.credential_secret_name) return reply({ success: false, error: "Supplier order endpoint, allowed host and Vault credential must be configured." }, 409);
      const target = new URL(endpoint);
      if (target.protocol !== "https:" || target.hostname.toLowerCase() !== allowedHost || target.username || target.password || (target.port && target.port !== "443")) {
        return reply({ success: false, error: "Supplier order endpoint must use HTTPS and match the exact approved allowed_host." }, 400);
      }
      const { data: credential, error: credentialError } = await admin.rpc("marketplace_supplier_read_secret", { p_secret_name: String(account.credential_secret_name) });
      if (credentialError || typeof credential !== "string" || !credential) return reply({ success: false, error: "Supplier credential is unavailable in Vault." }, 409);
      const requestHeaders = new Headers({ "Content-Type": "application/json", "Accept": "application/json", "Idempotency-Key": String(dispatch.idempotency_key) });
      const authHeader = safeText(config.auth_header_name, 80) ?? "Authorization";
      if (!/^[A-Za-z0-9-]+$/.test(authHeader)) return reply({ success: false, error: "Invalid supplier authentication header." }, 400);
      const scheme = safeText(config.auth_scheme, 30) ?? "Bearer";
      requestHeaders.set(authHeader, scheme.toLowerCase() === "raw" ? credential : scheme + " " + credential);
      const response = await fetch(endpoint, {
        method: "POST", headers: requestHeaders, redirect: "manual",
        body: JSON.stringify(dispatch.request_snapshot ?? {}),
        signal: AbortSignal.timeout(20000),
      });
      if (response.status >= 300 && response.status < 400) {
        return reply({ success: false, error: "Supplier order redirects are blocked. Configure the final HTTPS endpoint directly." }, 502);
      }
      const responseText = await response.text();
      if (new TextEncoder().encode(responseText).length > 200000) throw new Error("Supplier order response exceeds the 200 KB safety limit.");
      let responsePayload: unknown = {};
      try { responsePayload = responseText ? JSON.parse(responseText) : {}; } catch { responsePayload = { response_text: responseText.slice(0, 1000) }; }
      if (!response.ok) {
        const message = "Supplier order endpoint returned HTTP " + response.status + ".";
        await admin.from("marketplace_supplier_order_dispatches").update({ dispatch_status: "failed", last_error: message, response_snapshot: { http_status: response.status }, updated_at: new Date().toISOString() }).eq("id", dispatchId);
        return reply({ success: false, error: message }, 502);
      }
      const responseIdPath = safeText(config.response_order_id_path, 160) ?? "id";
      const externalOrderRef = safeText(pathValue(responsePayload, responseIdPath), 250);
      const { data: changed, error: updateError } = await admin.from("marketplace_supplier_order_dispatches")
        .update({ dispatch_status: "submitted", external_order_ref: externalOrderRef, submitted_at: new Date().toISOString(), response_snapshot: { http_status: response.status, external_order_ref: externalOrderRef }, last_error: null, updated_at: new Date().toISOString() })
        .eq("id", dispatchId).eq("dispatch_status", "approved").select("id,dispatch_status,external_order_ref,submitted_at").single();
      if (updateError) throw updateError;
      return reply({ success: true, dispatch: changed, message: "Approved order submitted to the supplier. The supplier API response was recorded." });
    }

    return reply({ success: false, error: "Unsupported action." }, 400);
  } catch (error) {
    const err = error && typeof error === "object" ? error as Record<string, unknown> : {};
    const diagnostic = {
      name: safeText(err.name ?? (error instanceof Error ? error.name : "NonErrorThrow"), 120),
      message: safeText(err.message ?? (typeof error === "string" ? error : "Unknown supplier engine error"), 1000),
      code: safeText(err.code, 80),
      details: safeText(err.details, 1000),
      hint: safeText(err.hint, 1000),
    };
    console.error("Marketplace supplier engine error:", JSON.stringify(diagnostic));
    return reply({ success: false, error: "Supplier engine request failed. Check the administrator logs." }, 500);
  }
});
