import re
import secrets
import httpx
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from auth import current_user
from config import get_settings
from services.mpesa import main_config, normalize_phone, initiate_stk, confirmed_stk_failure
from supabase import create_client

router = APIRouter()
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)




class SupplierApplicationRequest(BaseModel):
    supplier_kind: str
    business_name: str
    country_code: str
    currency_code: str
    integration_type: str
    business_email: str | None = None
    contact_phone: str
    website_url: str | None = None
    catalogue_feed_url: str | None = None
    business_registration_ref: str | None = None
    product_categories: list[str] = []
    estimated_sku_count: int | None = None
    notes: str | None = None


class SupplierSetupRequest(BaseModel):
    application_id: str
    phone_number: str


def db():
    settings = get_settings()
    if not settings.supabase_url or not settings.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Supabase database is not configured.")
    return create_client(settings.supabase_url.rstrip("/"), settings.supabase_service_role_key)


def supplier_config() -> dict:
    cfg = main_config()
    callback = str(cfg.get("callback_url") or "").strip()
    from urllib.parse import urlsplit
    parsed = urlsplit(callback)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
        raise HTTPException(status_code=503, detail="Supplier M-Pesa callback must be configured with the HTTPS Python backend origin.")
    # Always target this FastAPI service, even if the legacy environment value
    # still contains an old Edge Function or another callback path.
    base = f"{parsed.scheme}://{parsed.netloc}"
    cfg["callback_url"] = base + "/api/callbacks/supplier"
    return cfg




@router.post("/apply")
async def apply_supplier(body: SupplierApplicationRequest, user: dict = Depends(current_user)):
    supplier_kind = (body.supplier_kind or "").strip()
    business_name = (body.business_name or "").strip()[:160]
    country_code = (body.country_code or "").strip().upper()
    currency_code = (body.currency_code or "").strip().upper()
    integration_type = (body.integration_type or "").strip()
    email = (body.business_email or "").strip()[:254] or None
    phone_raw = (body.contact_phone or "").strip()
    phone = normalize_phone(phone_raw)
    website = (body.website_url or "").strip()[:2048] or None
    feed_url = (body.catalogue_feed_url or "").strip()[:2048] or None
    registration = (body.business_registration_ref or "").strip()[:160] or None
    notes = (body.notes or "").strip()[:2000] or None
    categories = [str(x).strip()[:80] for x in (body.product_categories or [])[:20] if str(x).strip()]
    sku_estimate = body.estimated_sku_count

    if (supplier_kind not in {"kenyan_supplier", "international_supplier"} or len(business_name) < 2
        or not re.fullmatch(r"[A-Z]{2}", country_code) or not re.fullmatch(r"[A-Z]{3}", currency_code)
        or integration_type not in {"manual", "json_feed", "aliexpress", "custom_api"}
        or (supplier_kind == "kenyan_supplier" and country_code != "KE")
        or (supplier_kind == "international_supplier" and country_code == "KE")
        or (integration_type == "aliexpress" and supplier_kind != "international_supplier")
        or (email and not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email))
        or not phone or (sku_estimate is not None and (sku_estimate < 0 or sku_estimate > 100000000))):
        raise HTTPException(status_code=400, detail="Supplier application details are invalid.")

    def valid_https(value: str | None) -> bool:
        if not value:
            return True
        from urllib.parse import urlparse
        parsed = urlparse(value)
        return parsed.scheme == "https" and bool(parsed.hostname) and not parsed.username and not parsed.password and parsed.port in (None, 443)

    if not valid_https(website) or not valid_https(feed_url) or (integration_type == "json_feed" and not feed_url):
        raise HTTPException(status_code=400, detail="Website and catalogue feed URLs must be valid HTTPS URLs; JSON feed applications must include a feed URL.")

    client = db()
    try:
        pending = client.table("marketplace_supplier_applications").select("id").eq(
            "applicant_user_id", user["id"]
        ).in_("application_status", ["pending", "under_review", "awaiting_payment", "failed_payment"]).limit(1).execute().data or []
        if pending:
            raise HTTPException(status_code=409, detail="You already have a supplier application awaiting review. Reference: " + str(pending[0]["id"]))
        inserted = client.table("marketplace_supplier_applications").insert({
            "applicant_user_id": user["id"],
            "supplier_kind": supplier_kind,
            "business_name": business_name,
            "country_code": country_code,
            "currency_code": currency_code,
            "integration_type": integration_type,
            "business_email": email,
            "contact_phone": phone_raw,
            "website_url": website,
            "catalogue_feed_url": feed_url,
            "business_registration_ref": registration,
            "product_categories": categories,
            "estimated_sku_count": sku_estimate,
            "notes": notes,
            "application_status": "awaiting_payment",
            "setup_fee_amount": 2500,
            "setup_fee_currency": "KES",
            "setup_payment_status": "awaiting_payment",
        }).select("id,supplier_kind,business_name,country_code,currency_code,integration_type,application_status,setup_fee_amount,setup_fee_currency,setup_payment_status,created_at").single().execute()
        application = inserted.data
        if not application:
            raise RuntimeError("Supplier application was not saved.")
        try:
            payment = await setup_payment(SupplierSetupRequest(application_id=application["id"], phone_number=phone_raw), user)
        except HTTPException as payment_error:
            raise HTTPException(status_code=502, detail={
                "message": payment_error.detail,
                "application_id": application["id"],
                "payment_required": True,
                "retry_required": True,
            })
        return {"success": True, "application": application, "application_id": application["id"], "payment": payment,
                "message": "Supplier application received. M-Pesa prompt sent by the Python backend; automatic approval follows verified payment."}
    except HTTPException:
        raise
    except Exception as exc:
        print("Supplier application error:", str(exc))
        raise HTTPException(status_code=500, detail="Unable to submit supplier application.")


@router.post("/setup-payment")
async def setup_payment(body: SupplierSetupRequest, user: dict = Depends(current_user)):
    application_id = body.application_id.strip()
    phone = normalize_phone(body.phone_number)
    if not UUID_RE.fullmatch(application_id):
        raise HTTPException(status_code=400, detail="A valid supplier application_id is required.")
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa phone number.")

    client = db()
    try:
        rows = client.table("marketplace_supplier_applications").select(
            "id,applicant_user_id,business_name,application_status,setup_fee_amount,setup_fee_currency,setup_payment_status"
        ).eq("id", application_id).eq("applicant_user_id", user["id"]).limit(1).execute().data or []
        if not rows:
            raise HTTPException(status_code=404, detail="Supplier application not found.")
        app = rows[0]
        if app.get("application_status") not in {"awaiting_payment", "failed_payment"}:
            raise HTTPException(status_code=409, detail="Supplier application is not awaiting setup payment.")
        if app.get("setup_payment_status") not in {"awaiting_payment", "failed"}:
            raise HTTPException(status_code=409, detail="Supplier setup payment is not eligible for a new STK request.")
        amount = int(float(app.get("setup_fee_amount") or 0))
        if app.get("setup_fee_currency") != "KES" or amount != 2500:
            raise HTTPException(status_code=409, detail="The server-side supplier setup fee must be KES 2,500.")

        cfg = supplier_config()
        if cfg.get("shortcode") != "4095377" or cfg.get("environment") != "production":
            raise HTTPException(status_code=503, detail="Production supplier M-Pesa configuration is not ready.")

        active = client.table("marketplace_supplier_setup_payments").select(
            "id,checkout_request_id"
        ).eq("application_id", application_id).in_("payment_status", ["pending", "processing"]).order(
            "created_at", desc=True
        ).limit(1).execute().data or []
        if active:
            existing = active[0]
            failure = await confirmed_stk_failure(cfg, existing.get("checkout_request_id"))
            if failure:
                now = datetime.now(timezone.utc).isoformat()
                client.table("marketplace_supplier_setup_payments").update({
                    "payment_status": "failed",
                    "result_code": failure["result_code"],
                    "result_description": failure["result_description"],
                    "updated_at": now,
                }).eq("id", existing["id"]).in_("payment_status", ["pending", "processing"]).execute()
                client.table("marketplace_supplier_applications").update({
                    "application_status": "failed_payment",
                    "setup_payment_status": "failed",
                    "updated_at": now,
                }).eq("id", application_id).eq("applicant_user_id", user["id"]).neq(
                    "setup_payment_status", "paid"
                ).execute()
                active = client.table("marketplace_supplier_setup_payments").select(
                    "id,checkout_request_id"
                ).eq("application_id", application_id).in_("payment_status", ["pending", "processing"]).limit(1).execute().data or []
            if active:
                raise HTTPException(status_code=409, detail="An earlier supplier STK request is still active with Safaricom. No duplicate prompt was sent; wait for the final result or callback.")

        reference = "MSUP" + secrets.token_hex(5).upper()
        now = datetime.now(timezone.utc).isoformat()
        try:
            inserted = client.table("marketplace_supplier_setup_payments").insert({
                "application_id": application_id,
                "applicant_user_id": user["id"],
                "amount": amount,
                "currency": "KES",
                "payment_status": "pending",
                "phone_number": phone,
                "account_reference": reference,
                "initiated_at": now,
            }).execute().data or []
        except Exception as insert_error:
            message = str(insert_error).lower()
            if "duplicate" in message or "unique" in message:
                raise HTTPException(status_code=409, detail="A supplier setup payment is already active. Refresh the application status before retrying.")
            raise
        if not inserted:
            raise RuntimeError("Supplier setup payment attempt could not be recorded.")
        payment_id = inserted[0]["id"]

        client.table("marketplace_supplier_applications").update({
            "setup_payment_status": "pending",
            "updated_at": now,
        }).eq("id", application_id).eq("applicant_user_id", user["id"]).execute()

        try:
            result = await initiate_stk(cfg, phone, amount, reference, "MEI One supplier setup")
            checkout = result["checkout_request_id"]
            merchant = result["merchant_request_id"]
            client.table("marketplace_supplier_setup_payments").update({
                "payment_status": "processing",
                "checkout_request_id": checkout,
                "merchant_request_id": merchant,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", payment_id).eq("payment_status", "pending").execute()
            linked = client.table("marketplace_supplier_setup_payments").select(
                "id,payment_status,checkout_request_id,merchant_request_id"
            ).eq("id", payment_id).eq("payment_status", "processing").eq(
                "checkout_request_id", checkout
            ).eq("merchant_request_id", merchant).limit(1).execute().data or []
            if not linked:
                raise RuntimeError("Safaricom accepted the STK prompt but the checkout reference could not be verified in the payment record.")

            early = client.table("marketplace_supplier_mpesa_callback_inbox").select(
                "payload"
            ).eq("checkout_request_id", checkout).is_("processed_at", "null").limit(1).execute().data or []
            if early and early[0].get("payload"):
                from routes.callbacks import process_supplier_callback
                await process_supplier_callback(early[0]["payload"])

            return {
                "success": True,
                "message": "M-Pesa prompt sent. Enter your PIN, then refresh your supplier application status.",
                "payment_id": payment_id,
                "amount": amount,
                "currency": "KES",
                "account_reference": reference,
                "checkout_request_id": checkout,
                "shortcode": cfg["shortcode"],
                "transaction_type": cfg["transaction_type"],
            }
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            if getattr(exc, "stk_rejected", False) or (status_code and 400 <= status_code < 500):
                client.table("marketplace_supplier_setup_payments").update({
                    "payment_status": "failed",
                    "result_description": str(exc)[:500],
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                client.table("marketplace_supplier_applications").update({
                    "application_status": "failed_payment",
                    "setup_payment_status": "failed",
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", application_id).eq("applicant_user_id", user["id"]).neq(
                    "setup_payment_status", "paid"
                ).execute()
                raise HTTPException(status_code=502, detail="Safaricom rejected the supplier setup STK request. You may safely retry.")
            if not getattr(exc, "uncertain", False):
                client.table("marketplace_supplier_setup_payments").update({
                    "payment_status": "failed",
                    "result_description": ("STK was not submitted: " + str(exc))[:500],
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                client.table("marketplace_supplier_applications").update({
                    "application_status": "failed_payment",
                    "setup_payment_status": "failed",
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", application_id).eq("applicant_user_id", user["id"]).neq(
                    "setup_payment_status", "paid"
                ).execute()
                raise HTTPException(status_code=503, detail="Supplier setup STK was not submitted. Check the production payment configuration before retrying.")
            client.table("marketplace_supplier_setup_payments").update({
                "result_description": ("Supplier STK outcome uncertain: " + str(exc))[:500],
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", payment_id).execute()
            raise HTTPException(status_code=503, detail="Supplier STK outcome is uncertain. Do not retry until the payment is reconciled.")
    except HTTPException:
        raise
    except Exception as exc:
        print("Supplier setup payment error:", str(exc))
        raise HTTPException(status_code=500, detail="Unable to initiate supplier setup payment.")


@router.post("/internal/run-due")
async def supplier_internal_run_due(request: Request):
    """Private pg_cron entry point. Uses the existing Vault-held scheduler secret."""
    supplied = request.headers.get("x-supplier-engine-secret", "")
    if not supplied or len(supplied) > 4096:
        raise HTTPException(status_code=401, detail="Invalid scheduler credential.")
    client = db()
    try:
        expected = client.rpc(
            "marketplace_supplier_read_secret",
            {"p_secret_name": "marketplace_supplier_engine_cron_secret"},
        ).execute().data
        if not isinstance(expected, str) or not expected or not secrets.compare_digest(supplied, expected):
            raise HTTPException(status_code=401, detail="Invalid scheduler credential.")
        claimed = client.rpc(
            "marketplace_supplier_claim_due_accounts", {"p_limit": 20}
        ).execute().data or []
        results = []
        for account in claimed:
            results.append(await _supplier_sync_account(client, account))
        return {"success": True, "claimed": len(results), "results": results}
    except HTTPException:
        raise
    except Exception as exc:
        print("Supplier scheduled sync failed:", str(exc))
        raise HTTPException(status_code=503, detail="Scheduled supplier sync is temporarily unavailable.")


# Administrator read APIs are served by the Python backend. Mutations are migrated
# separately so each operation can retain its existing approval and audit rules.
from auth import current_admin

@router.post("/admin/action")
async def supplier_admin_read_action(body: dict, admin: dict = Depends(current_admin)):
    action = str(body.get("action") or "").strip()
    client = db()
    try:
        if action == "health":
            accounts = client.table("marketplace_supplier_accounts").select("id", count="exact", head=True).execute()
            due = client.table("marketplace_supplier_accounts").select("id", count="exact", head=True).eq("auto_sync_enabled", True).eq("connection_status", "active").eq("approval_status", "approved").execute()
            mappings = client.table("marketplace_supplier_product_mappings").select("id", count="exact", head=True).execute()
            dispatches = client.table("marketplace_supplier_order_dispatches").select("id", count="exact", head=True).eq("dispatch_status", "awaiting_approval").execute()
            pending = client.table("marketplace_supplier_applications").select("id", count="exact", head=True).in_("application_status", ["pending", "under_review", "awaiting_payment", "failed_payment"]).execute()
            approved = client.table("marketplace_supplier_accounts").select("id", count="exact", head=True).eq("approval_status", "approved").execute()
            return {"success": True, "engine": "python-supplier-engine", "version": "1.0.0",
                    "total_accounts": accounts.count or 0, "approved_accounts": approved.count or 0,
                    "pending_applications": pending.count or 0, "awaiting_approval_dispatches": dispatches.count or 0,
                    "total_mappings": mappings.count or 0, "sync_enabled_accounts": due.count or 0,
                    "accounts": accounts.count or 0, "mapped_products": mappings.count or 0,
                    "dispatches_awaiting_approval": dispatches.count or 0}
        if action == "list_supplier_applications":
            query = client.table("marketplace_supplier_applications").select(
                "id,applicant_user_id,supplier_kind,business_name,country_code,currency_code,business_email,contact_phone,website_url,integration_type,catalogue_feed_url,business_registration_ref,product_categories,estimated_sku_count,notes,application_status,reviewed_at,review_notes,created_supplier_account_id,created_at"
            ).order("created_at", desc=True).limit(200)
            status_filter = str(body.get("application_status") or "")
            if status_filter in {"pending", "under_review", "approved", "rejected"}:
                query = query.eq("application_status", status_filter)
            return {"success": True, "applications": query.execute().data or []}
        if action == "list_accounts":
            rows = client.table("marketplace_supplier_accounts").select(
                "id,supplier_kind,provider_code,display_name,marketplace_shop_id,country_code,currency_code,connection_mode,connection_status,approval_status,sync_interval_minutes,auto_sync_enabled,order_requires_approval,last_synced_at,next_sync_at,last_error,created_at"
            ).order("created_at", desc=True).limit(100).execute().data or []
            return {"success": True, "accounts": rows}
        if action == "list_local_shops":
            shops = client.table("marketplace_shops").select(
                "id,shop_name,shop_type,category,county,town,phone,mpesa_phone,email,status,created_at"
            ).order("created_at", desc=True).limit(250).execute().data or []
            ids = [str(x["id"]) for x in shops if x.get("id")]
            linked = client.table("marketplace_supplier_accounts").select(
                "id,marketplace_shop_id,connection_status,approval_status,auto_sync_enabled,last_synced_at"
            ).in_("marketplace_shop_id", ids).eq("supplier_kind", "local_shop").execute().data or [] if ids else []
            by_shop = {str(x.get("marketplace_shop_id")): x for x in linked}
            return {"success": True, "shops": [{**x, "supplier_account": by_shop.get(str(x.get("id")))} for x in shops]}
        if action == "list_product_mappings":
            mappings = client.table("marketplace_supplier_product_mappings").select(
                "id,supplier_account_id,marketplace_product_id,external_product_id,external_variant_id,supplier_sku,source_url,source_title,source_description,source_category,source_currency,source_unit_price,source_stock_quantity,source_stock_status,mapping_status,source_updated_at,last_synced_at,last_error,created_at"
            ).order("created_at", desc=True).limit(500).execute().data or []
            account_ids = list({str(x["supplier_account_id"]) for x in mappings if x.get("supplier_account_id")})
            product_ids = list({str(x["marketplace_product_id"]) for x in mappings if x.get("marketplace_product_id")})
            accounts = client.table("marketplace_supplier_accounts").select(
                "id,display_name,supplier_kind,provider_code,approval_status,connection_status,currency_code"
            ).in_("id", account_ids).execute().data or [] if account_ids else []
            products = client.table("marketplace_products").select(
                "id,product_name,product_status,retail_price,shop_id"
            ).in_("id", product_ids).execute().data or [] if product_ids else []
            account_map = {str(x["id"]): x for x in accounts}
            product_map = {str(x["id"]): x for x in products}
            return {"success": True, "mappings": [{**x, "supplier_account": account_map.get(str(x.get("supplier_account_id"))),
                    "marketplace_product": product_map.get(str(x.get("marketplace_product_id")))} for x in mappings]}
        if action == "list_dispatches":
            allowed = {"awaiting_approval", "approved", "rejected", "accepted", "submitted", "failed", "cancelled"}
            status_filter = str(body.get("dispatch_status") or "")
            if status_filter and status_filter not in allowed:
                raise HTTPException(status_code=400, detail="Invalid dispatch status filter.")
            query = client.table("marketplace_supplier_order_dispatches").select(
                "id,order_id,supplier_account_id,dispatch_status,approval_required,request_snapshot,response_snapshot,external_order_ref,idempotency_key,approved_by,approved_at,submitted_at,last_error,created_at,updated_at"
            ).order("created_at", desc=True).limit(200)
            if status_filter:
                query = query.eq("dispatch_status", status_filter)
            rows = query.execute().data or []
            order_ids = list({str(x["order_id"]) for x in rows if x.get("order_id")})
            account_ids = list({str(x["supplier_account_id"]) for x in rows if x.get("supplier_account_id")})
            orders = client.table("marketplace_orders").select(
                "id,order_number,order_status,payment_status,total_amount,currency,delivery_address,delivery_phone,created_at"
            ).in_("id", order_ids).execute().data or [] if order_ids else []
            accounts = client.table("marketplace_supplier_accounts").select(
                "id,display_name,supplier_kind,provider_code,country_code,currency_code,approval_status,connection_status"
            ).in_("id", account_ids).execute().data or [] if account_ids else []
            dispatch_ids = [str(x["id"]) for x in rows if x.get("id")]
            items = client.table("marketplace_supplier_order_items").select("dispatch_id,id,quantity,source_currency,source_unit_price").in_("dispatch_id", dispatch_ids).execute().data or [] if dispatch_ids else []
            order_map = {str(x["id"]): x for x in orders}
            account_map = {str(x["id"]): x for x in accounts}
            counts = {}
            for item in items:
                key = str(item.get("dispatch_id"))
                counts[key] = counts.get(key, 0) + 1
            return {"success": True, "dispatches": [{**x, "order": order_map.get(str(x.get("order_id"))),
                    "supplier_account": account_map.get(str(x.get("supplier_account_id"))),
                    "item_count": counts.get(str(x.get("id")), 0)} for x in rows]}
        raise HTTPException(status_code=400, detail="Unsupported Python supplier read action.")
    except HTTPException:
        raise
    except Exception as exc:
        print("Supplier administrator read error:", action, str(exc))
        raise HTTPException(status_code=503, detail="Unable to load supplier management data.")



def _supplier_safe_text(value, limit=500):
    if value is None:
        return None
    text_value = str(value).strip()
    return text_value[:limit] if text_value else None


def _supplier_path_value(value, path):
    current = value
    for part in str(path or "").split("."):
        if not part:
            continue
        if isinstance(current, dict):
            current = current.get(part)
        elif isinstance(current, list) and part.isdigit() and int(part) < len(current):
            current = current[int(part)]
        else:
            return None
    return current


def _supplier_safe_images(value):
    if not isinstance(value, list):
        value = [value] if value else []
    result = []
    for item in value[:12]:
        candidate = _supplier_safe_text(item, 2048)
        if candidate and candidate.startswith("https://"):
            result.append(candidate)
    return result


async def _supplier_sync_account(client, account):
    account_id = str(account["id"])
    provider = str(account.get("provider_code") or "")
    started = datetime.now(timezone.utc).isoformat()
    run_result = client.table("marketplace_supplier_sync_runs").insert({
        "supplier_account_id": account_id, "run_type": "catalogue",
        "status": "running", "started_at": started
    }).execute()
    run = (run_result.data or [None])[0]
    if not run:
        return {"success": False, "account_id": account_id, "error": "Could not create sync audit record."}
    run_id = run["id"]
    seen = created = updated = skipped = errors = 0
    try:
        if account.get("approval_status") != "approved" or account.get("connection_status") != "active":
            raise ValueError("Supplier account must be approved and active before synchronisation.")
        if provider in {"local_shop", "manual"}:
            client.table("marketplace_supplier_sync_runs").update({
                "status": "skipped", "finished_at": datetime.now(timezone.utc).isoformat(),
                "error_summary": "Native MEI One seller portal; no external feed is configured."
            }).eq("id", run_id).execute()
            return {"success": True, "skipped": True, "account_id": account_id, "reason": "native_seller_portal"}
        if provider == "aliexpress":
            client.table("marketplace_supplier_sync_runs").update({
                "status": "skipped", "finished_at": datetime.now(timezone.utc).isoformat(),
                "error_summary": "AliExpress adapter is not configured."
            }).eq("id", run_id).execute()
            return {"success": True, "skipped": True, "account_id": account_id, "reason": "aliexpress_adapter_not_configured"}
        if provider not in {"json_feed", "custom_api"}:
            raise ValueError("Unsupported supplier adapter.")
        config = account.get("config") if isinstance(account.get("config"), dict) else {}
        endpoint = _supplier_safe_text(config.get("products_endpoint"), 2048)
        allowed_host = (_supplier_safe_text(config.get("allowed_host"), 253) or "").lower()
        from urllib.parse import urlparse
        parsed = urlparse(endpoint or "")
        if parsed.scheme != "https" or not parsed.hostname or parsed.hostname.lower() != allowed_host or parsed.username or parsed.password or parsed.port not in (None, 443):
            raise ValueError("Supplier endpoint must use HTTPS and match the exact approved allowed_host.")
        headers = {"Accept": "application/json"}
        if account.get("credential_secret_name"):
            secret = client.rpc("marketplace_supplier_read_secret", {"p_secret_name": str(account["credential_secret_name"])}).execute().data
            if not isinstance(secret, str) or not secret:
                raise ValueError("Supplier credential is missing from Supabase Vault.")
            header_name = _supplier_safe_text(config.get("auth_header_name"), 80) or "Authorization"
            if not re.fullmatch(r"[A-Za-z0-9-]+", header_name):
                raise ValueError("Invalid configured authentication header.")
            scheme = _supplier_safe_text(config.get("auth_scheme"), 30) or "Bearer"
            headers[header_name] = secret if scheme.lower() == "raw" else scheme + " " + secret
        async with httpx.AsyncClient(timeout=20, follow_redirects=False) as http:
            response = await http.get(endpoint, headers=headers)
        if 300 <= response.status_code < 400:
            raise ValueError("Supplier feed redirects are blocked. Configure the final HTTPS feed URL directly.")
        if response.status_code in (401, 403):
            client.table("marketplace_supplier_accounts").update({
                "connection_status": "reauth_required", "last_error": "Supplier rejected the configured credentials.",
                "updated_at": datetime.now(timezone.utc).isoformat()
            }).eq("id", account_id).execute()
            raise ValueError("Supplier authentication failed; reconnect credentials.")
        response.raise_for_status()
        if len(response.content) > 2_000_000:
            raise ValueError("Supplier feed exceeds the 2 MB safety limit.")
        payload = response.json()
        items_key = _supplier_safe_text(config.get("items_key"), 160)
        items = _supplier_path_value(payload, items_key) if items_key else payload
        if not isinstance(items, list):
            raise ValueError("Supplier feed must resolve to a JSON array.")
        field_map = config.get("field_map") if isinstance(config.get("field_map"), dict) else {}
        def field(item, key, fallback):
            return _supplier_path_value(item, _supplier_safe_text(field_map.get(key), 160) or fallback)
        for item in items[:5000]:
            seen += 1
            external_id = _supplier_safe_text(field(item, "id", "id"), 250)
            title = _supplier_safe_text(field(item, "title", "title"), 500)
            if not external_id or not title:
                skipped += 1; errors += 1; continue
            raw_price, raw_stock = field(item, "price", "price"), field(item, "stock", "stock")
            try:
                price = None if raw_price in (None, "") else float(raw_price)
                stock_num = None if raw_stock in (None, "") else int(raw_stock)
                if price is not None and (price < 0 or not __import__("math").isfinite(price)): raise ValueError()
                if stock_num is not None and stock_num < 0: raise ValueError()
            except (ValueError, TypeError, OverflowError):
                skipped += 1; errors += 1; continue
            currency = (_supplier_safe_text(field(item, "currency", "currency"), 3) or str(account.get("currency_code") or "")).upper()
            if not re.fullmatch(r"[A-Z]{3}", currency):
                skipped += 1; errors += 1; continue
            variant = _supplier_safe_text(field(item, "variant_id", "variant_id"), 250) or ""
            found = client.table("marketplace_supplier_product_mappings").select(
                "id,mapping_status,source_unit_price,source_stock_quantity"
            ).eq("supplier_account_id", account_id).eq("external_product_id", external_id).eq("external_variant_id", variant).maybe_single().execute().data
            changed = bool(found and (
                float(found.get("source_unit_price") if found.get("source_unit_price") is not None else -1) != (price if price is not None else -1) or
                int(found.get("source_stock_quantity") if found.get("source_stock_quantity") is not None else -1) != (stock_num if stock_num is not None else -1)
            ))
            status = found.get("mapping_status", "new") if found else "new"
            if found and changed and status == "linked":
                status = "review_required"
            now = datetime.now(timezone.utc).isoformat()
            record = {
                "supplier_account_id": account_id, "external_product_id": external_id, "external_variant_id": variant,
                "supplier_sku": _supplier_safe_text(field(item, "sku", "sku"), 160),
                "source_url": _supplier_safe_text(field(item, "url", "url"), 2048),
                "source_title": title, "source_description": _supplier_safe_text(field(item, "description", "description"), 5000),
                "source_category": _supplier_safe_text(field(item, "category", "category"), 200),
                "source_image_urls": _supplier_safe_images(field(item, "images", "images")),
                "source_currency": currency, "source_unit_price": price, "source_stock_quantity": stock_num,
                "source_stock_status": _supplier_safe_text(field(item, "stock_status", "stock_status"), 80),
                "source_payload": {"source": "json_feed", "imported_at": now}, "mapping_status": status,
                "source_updated_at": now, "last_synced_at": now,
                "last_error": "Supplier price or stock changed; review before updating the live listing." if changed and status == "review_required" else None,
                "updated_at": now
            }
            try:
                client.table("marketplace_supplier_product_mappings").upsert(
                    record, on_conflict="supplier_account_id,external_product_id,external_variant_id"
                ).execute()
                if found: updated += 1
                else: created += 1
            except Exception:
                errors += 1; skipped += 1
        finished = datetime.now(timezone.utc).isoformat()
        status = "partial" if errors and (created + updated) else ("failed" if errors else "succeeded")
        client.table("marketplace_supplier_sync_runs").update({
            "status": status, "records_seen": seen, "records_created": created, "records_updated": updated,
            "records_skipped": skipped, "error_count": errors, "finished_at": finished,
            "error_summary": "Some supplier records were invalid or could not be saved." if errors else None
        }).eq("id", run_id).execute()
        client.table("marketplace_supplier_accounts").update({
            "connection_status": "active", "last_synced_at": finished,
            "last_error": "Some supplier records need review." if errors else None,
            "next_sync_at": (datetime.now(timezone.utc) + __import__("datetime").timedelta(minutes=int(account.get("sync_interval_minutes") or 15))).isoformat(),
            "updated_at": finished
        }).eq("id", account_id).execute()
        return {"success": errors == 0, "account_id": account_id, "status": status,
                "records_seen": seen, "records_created": created, "records_updated": updated,
                "records_skipped": skipped, "errors": errors}
    except Exception as exc:
        message = str(exc)[:1000]
        now = datetime.now(timezone.utc).isoformat()
        client.table("marketplace_supplier_sync_runs").update({
            "status": "failed", "finished_at": now, "error_count": max(errors, 1), "error_summary": message
        }).eq("id", run_id).execute()
        client.table("marketplace_supplier_accounts").update({"last_error": message, "updated_at": now}).eq("id", account_id).execute()
        return {"success": False, "account_id": account_id, "error": message}


async def _supplier_submit_dispatch(client, dispatch_id):
    dispatch = client.table("marketplace_supplier_order_dispatches").select(
        "id,order_id,supplier_account_id,dispatch_status,idempotency_key,request_snapshot"
    ).eq("id", dispatch_id).maybe_single().execute().data
    if not dispatch or dispatch.get("dispatch_status") != "approved":
        raise HTTPException(status_code=409, detail="Only explicitly approved supplier dispatches can be submitted.")
    order = client.table("marketplace_orders").select("payment_status").eq("id", dispatch["order_id"]).single().execute().data
    if not order or order.get("payment_status") != "paid":
        raise HTTPException(status_code=409, detail="Marketplace payment must remain verified before supplier submission.")
    account = client.table("marketplace_supplier_accounts").select(
        "id,supplier_kind,provider_code,connection_status,approval_status,credential_secret_name,config"
    ).eq("id", dispatch["supplier_account_id"]).single().execute().data
    if account.get("approval_status") != "approved" or account.get("connection_status") != "active":
        raise HTTPException(status_code=409, detail="Supplier account is not active and approved.")
    now = datetime.now(timezone.utc).isoformat()
    if account.get("supplier_kind") == "local_shop":
        changed = client.table("marketplace_supplier_order_dispatches").update({
            "dispatch_status": "accepted", "submitted_at": now,
            "response_snapshot": {"route": "native_mei_seller_portal", "accepted_at": now}, "updated_at": now
        }).eq("id", dispatch_id).eq("dispatch_status", "approved").execute().data
        if not changed:
            raise HTTPException(status_code=409, detail="Dispatch state changed; refresh and retry.")
        return {"success": True, "dispatch": changed[0], "message": "Order handed to the connected local MEI One shop. No external payment was made."}
    if account.get("provider_code") == "aliexpress":
        raise HTTPException(status_code=409, detail="AliExpress order adapter is not configured.")
    config = account.get("config") if isinstance(account.get("config"), dict) else {}
    endpoint = _supplier_safe_text(config.get("orders_endpoint"), 2048)
    allowed_host = (_supplier_safe_text(config.get("allowed_host"), 253) or "").lower()
    if not endpoint or not allowed_host or not account.get("credential_secret_name"):
        raise HTTPException(status_code=409, detail="Supplier order endpoint, allowed host and Vault credential must be configured.")
    from urllib.parse import urlparse
    parsed = urlparse(endpoint)
    if parsed.scheme != "https" or not parsed.hostname or parsed.hostname.lower() != allowed_host or parsed.username or parsed.password or parsed.port not in (None, 443):
        raise HTTPException(status_code=400, detail="Supplier order endpoint must use HTTPS and match the exact approved allowed_host.")
    credential = client.rpc("marketplace_supplier_read_secret", {"p_secret_name": str(account["credential_secret_name"])}).execute().data
    if not isinstance(credential, str) or not credential:
        raise HTTPException(status_code=409, detail="Supplier credential is unavailable in Vault.")
    header_name = _supplier_safe_text(config.get("auth_header_name"), 80) or "Authorization"
    if not re.fullmatch(r"[A-Za-z0-9-]+", header_name):
        raise HTTPException(status_code=400, detail="Invalid supplier authentication header.")
    scheme = _supplier_safe_text(config.get("auth_scheme"), 30) or "Bearer"
    headers = {"Content-Type": "application/json", "Accept": "application/json",
               "Idempotency-Key": str(dispatch.get("idempotency_key") or "")}
    headers[header_name] = credential if scheme.lower() == "raw" else scheme + " " + credential
    async with httpx.AsyncClient(timeout=20, follow_redirects=False) as http:
        response = await http.post(endpoint, headers=headers, json=dispatch.get("request_snapshot") or {})
    if 300 <= response.status_code < 400:
        raise HTTPException(status_code=502, detail="Supplier order redirects are blocked. Configure the final HTTPS endpoint directly.")
    if len(response.content) > 200_000:
        raise HTTPException(status_code=502, detail="Supplier order response exceeds the 200 KB safety limit.")
    if not response.is_success:
        message = "Supplier order endpoint returned HTTP " + str(response.status_code) + "."
        client.table("marketplace_supplier_order_dispatches").update({
            "dispatch_status": "failed", "last_error": message,
            "response_snapshot": {"http_status": response.status_code}, "updated_at": now
        }).eq("id", dispatch_id).eq("dispatch_status", "approved").execute()
        raise HTTPException(status_code=502, detail=message)
    try:
        payload = response.json() if response.content else {}
    except ValueError:
        payload = {"response_text": response.text[:1000]}
    response_path = _supplier_safe_text(config.get("response_order_id_path"), 160) or "id"
    external_ref = _supplier_safe_text(_supplier_path_value(payload, response_path), 250)
    changed = client.table("marketplace_supplier_order_dispatches").update({
        "dispatch_status": "submitted", "external_order_ref": external_ref, "submitted_at": now,
        "response_snapshot": {"http_status": response.status_code, "external_order_ref": external_ref},
        "last_error": None, "updated_at": now
    }).eq("id", dispatch_id).eq("dispatch_status", "approved").execute().data
    if not changed:
        raise HTTPException(status_code=409, detail="Supplier responded, but dispatch state changed. Check the supplier before retrying.")
    return {"success": True, "dispatch": changed[0], "message": "Approved order submitted to supplier; API response recorded."}


@router.post("/admin/mutate")
async def supplier_admin_mutation(body: dict, admin: dict = Depends(current_admin)):
    action = str(body.get("action") or "").strip()
    role = str(admin.get("role") or "").upper()
    actor_id = admin.get("user_id")
    if not actor_id:
        raise HTTPException(status_code=403, detail="Administrator identity is unavailable.")
    # Supplier operations are restricted to active operational administrators.
    allowed_roles = {"SUPER_ADMIN", "ADMIN", "OPERATIONS"}
    if role not in allowed_roles:
        raise HTTPException(status_code=403, detail="Your administrator role cannot change supplier records.")
    client = db()
    now = datetime.now(timezone.utc).isoformat()
    try:
        if action == "review_supplier_application":
            app_id = str(body.get("application_id") or "").strip()
            decision = str(body.get("decision") or "").strip()
            if not UUID_RE.fullmatch(app_id) or decision not in {"approved", "rejected"}:
                raise HTTPException(status_code=400, detail="A valid application ID and approved/rejected decision are required.")
            settings = get_settings()
            access_token = admin.get("_access_token")
            if not access_token or not settings.supabase_url or not settings.supabase_anon_key:
                raise HTTPException(status_code=503, detail="Secure application review authentication is unavailable.")
            rpc_headers = {
                "apikey": settings.supabase_anon_key,
                "Authorization": "Bearer " + access_token,
                "Content-Type": "application/json",
            }
            rpc_payload = {
                "p_application_id": app_id, "p_decision": decision,
                "p_admin_user_id": actor_id, "p_review_notes": str(body.get("review_notes") or "")[:2000] or None
            }
            async with httpx.AsyncClient(timeout=20) as rpc_client:
                rpc_response = await rpc_client.post(
                    settings.supabase_url.rstrip("/") + "/rest/v1/rpc/marketplace_supplier_review_application",
                    headers=rpc_headers, json=rpc_payload
                )
            if rpc_response.status_code >= 400:
                print("Supplier application review RPC rejected:", rpc_response.status_code, rpc_response.text[:500])
                raise HTTPException(status_code=409, detail="Supplier application review could not be completed. Refresh and verify the application status.")
            return rpc_response.json()
        if action == "create_account":
            kind = str(body.get("supplier_kind") or "")
            provider = str(body.get("provider_code") or "")
            name = str(body.get("display_name") or "").strip()[:160]
            country = str(body.get("country_code") or "").upper()
            currency = str(body.get("currency_code") or "").upper()
            mode = str(body.get("connection_mode") or "api")
            shop_id = str(body.get("marketplace_shop_id") or "").strip() or None
            if kind not in {"local_shop", "kenyan_supplier", "international_supplier"} or provider not in {"local_shop", "manual", "json_feed", "aliexpress", "custom_api"} or not name or not re.fullmatch(r"[A-Z]{2}", country) or not re.fullmatch(r"[A-Z]{3}", currency) or mode not in {"manual", "api", "feed", "csv", "webhook"}:
                raise HTTPException(status_code=400, detail="Supplier connection details are invalid.")
            if (kind == "local_shop") != (provider == "local_shop") or (kind == "local_shop" and not shop_id):
                raise HTTPException(status_code=400, detail="Local shops must reference an existing approved shop.")
            initial_status, initial_approval = "pending", "pending"
            if kind == "local_shop":
                shop = client.table("marketplace_shops").select("id,status,shop_name").eq("id", shop_id).maybe_single().execute().data
                if not shop or shop.get("status") != "approved":
                    raise HTTPException(status_code=409, detail="Only an approved MEI One shop can be connected.")
                existing = client.table("marketplace_supplier_accounts").select("id").eq("marketplace_shop_id", shop_id).eq("supplier_kind", "local_shop").maybe_single().execute().data
                if existing:
                    return {"success": True, "account": existing, "already_onboarded": True}
                initial_status, initial_approval = "active", "approved"
            config = body.get("config") or {}
            if not isinstance(config, dict) or any(any(word in str(k).lower() for word in ("key", "secret", "token", "password", "credential")) for k in config):
                raise HTTPException(status_code=400, detail="Credentials must be stored separately in Vault.")
            inserted = client.table("marketplace_supplier_accounts").insert({
                "supplier_kind": kind, "provider_code": provider, "display_name": name,
                "marketplace_shop_id": shop_id, "country_code": country, "currency_code": currency,
                "connection_mode": mode, "connection_status": initial_status, "approval_status": initial_approval,
                "config": config, "created_by": actor_id, "auto_sync_enabled": False, "order_requires_approval": True
            }).execute().data
            return {"success": True, "account": (inserted or [None])[0], "message": "Supplier account created; external suppliers remain pending approval."}
        if action == "update_account":
            account_id = str(body.get("supplier_account_id") or "").strip()
            if not UUID_RE.fullmatch(account_id):
                raise HTTPException(status_code=400, detail="A valid supplier account ID is required.")
            patch = {"updated_at": now}
            if "approval_status" in body:
                if body["approval_status"] not in {"pending", "approved", "suspended"}: raise HTTPException(status_code=400, detail="Invalid approval status.")
                patch["approval_status"] = body["approval_status"]
            if "connection_status" in body:
                if body["connection_status"] not in {"pending", "active", "paused", "error", "reauth_required"}: raise HTTPException(status_code=400, detail="Invalid connection status.")
                patch["connection_status"] = body["connection_status"]
            if "auto_sync_enabled" in body: patch["auto_sync_enabled"] = body["auto_sync_enabled"] is True
            if "sync_interval_minutes" in body:
                interval = int(body["sync_interval_minutes"])
                if interval < 5 or interval > 1440: raise HTTPException(status_code=400, detail="Sync interval must be 5–1440 minutes.")
                patch["sync_interval_minutes"] = interval
            current = client.table("marketplace_supplier_accounts").select("approval_status,connection_status").eq("id", account_id).maybe_single().execute().data
            if not current: raise HTTPException(status_code=404, detail="Supplier account not found.")
            if patch.get("auto_sync_enabled") is True and patch.get("approval_status", current["approval_status"]) != "approved":
                raise HTTPException(status_code=409, detail="Approve the supplier before enabling automatic sync.")
            updated = client.table("marketplace_supplier_accounts").update(patch).eq("id", account_id).execute().data
            return {"success": True, "account": (updated or [None])[0]}
        if action == "provision_approved_local_shops":
            shops = client.table("marketplace_shops").select("id,shop_name,owner_user_id").eq("status", "approved").limit(500).execute().data or []
            created = existing = 0
            for shop in shops:
                current = client.table("marketplace_supplier_accounts").select("id").eq("marketplace_shop_id", shop["id"]).eq("supplier_kind", "local_shop").maybe_single().execute().data
                if current: existing += 1; continue
                client.table("marketplace_supplier_accounts").insert({
                    "supplier_kind": "local_shop", "provider_code": "local_shop", "display_name": shop.get("shop_name"),
                    "marketplace_shop_id": shop["id"], "country_code": "KE", "currency_code": "KES",
                    "connection_mode": "manual", "connection_status": "active", "approval_status": "approved",
                    "auto_sync_enabled": False, "order_requires_approval": True, "created_by": shop.get("owner_user_id")
                }).execute()
                created += 1
            return {"success": True, "approved_shops": len(shops), "created": created, "created_count": created, "already_onboarded": existing}
        if action == "create_manual_mapping":
            account_id = str(body.get("supplier_account_id") or "").strip()
            external_id = str(body.get("external_product_id") or "").strip()[:250]
            title = str(body.get("source_title") or "").strip()[:500]
            variant = str(body.get("external_variant_id") or "").strip()[:250]
            if not UUID_RE.fullmatch(account_id) or not external_id or not title:
                raise HTTPException(status_code=400, detail="Supplier account, external product ID and title are required.")
            account = client.table("marketplace_supplier_accounts").select("id,supplier_kind,approval_status,connection_status,currency_code").eq("id", account_id).maybe_single().execute().data
            if not account: raise HTTPException(status_code=404, detail="Supplier account not found.")
            if account["supplier_kind"] == "local_shop": raise HTTPException(status_code=409, detail="Local shops use their existing MEI One catalogue.")
            if account["approval_status"] != "approved" or account["connection_status"] != "active": raise HTTPException(status_code=409, detail="Supplier must be approved and active.")
            currency = str(body.get("source_currency") or account.get("currency_code") or "").upper()
            price_raw, stock_raw = body.get("source_unit_price"), body.get("source_stock_quantity")
            price = None if price_raw in (None, "") else float(price_raw)
            stock = None if stock_raw in (None, "") else int(stock_raw)
            if not re.fullmatch(r"[A-Z]{3}", currency) or (price is not None and (price < 0 or not __import__("math").isfinite(price))) or (stock is not None and stock < 0):
                raise HTTPException(status_code=400, detail="Invalid currency, price or stock quantity.")
            source_url = str(body.get("source_url") or "").strip()[:2048] or None
            if source_url:
                from urllib.parse import urlparse
                u = urlparse(source_url)
                if u.scheme != "https" or not u.hostname or u.username or u.password or u.port not in (None, 443): raise HTTPException(status_code=400, detail="Product URL must be HTTPS.")
            existing = client.table("marketplace_supplier_product_mappings").select("id").eq("supplier_account_id", account_id).eq("external_product_id", external_id).eq("external_variant_id", variant).maybe_single().execute().data
            if existing: raise HTTPException(status_code=409, detail="This supplier product variant is already registered.")
            row = client.table("marketplace_supplier_product_mappings").insert({
                "supplier_account_id": account_id, "external_product_id": external_id, "external_variant_id": variant,
                "supplier_sku": str(body.get("supplier_sku") or "")[:160] or None, "source_url": source_url,
                "source_title": title, "source_description": str(body.get("source_description") or "")[:5000] or None,
                "source_category": str(body.get("source_category") or "")[:200] or None, "source_currency": currency,
                "source_unit_price": price, "source_stock_quantity": stock, "source_stock_status": str(body.get("source_stock_status") or "")[:80] or None,
                "mapping_status": "new", "source_payload": {"source": "manual_admin_entry", "created_by": actor_id}, "source_updated_at": now
            }).execute().data
            return {"success": True, "mapping": (row or [None])[0], "message": "Supplier product recorded for review."}
        if action == "link_product":
            mapping_id = str(body.get("mapping_id") or "").strip()
            product_id = str(body.get("marketplace_product_id") or "").strip()
            if not UUID_RE.fullmatch(mapping_id) or not UUID_RE.fullmatch(product_id): raise HTTPException(status_code=400, detail="Valid mapping and product IDs are required.")
            mapping = client.table("marketplace_supplier_product_mappings").select("id,supplier_account_id").eq("id", mapping_id).maybe_single().execute().data
            if not mapping: raise HTTPException(status_code=404, detail="Supplier mapping not found.")
            account = client.table("marketplace_supplier_accounts").select("supplier_kind,marketplace_shop_id").eq("id", mapping["supplier_account_id"]).single().execute().data
            product = client.table("marketplace_products").select("id,shop_id").eq("id", product_id).maybe_single().execute().data
            if not product: raise HTTPException(status_code=404, detail="Marketplace product not found.")
            if account["supplier_kind"] == "local_shop" and account.get("marketplace_shop_id") != product.get("shop_id"): raise HTTPException(status_code=403, detail="Local supplier products must belong to their own shop.")
            changed = client.table("marketplace_supplier_product_mappings").update({"marketplace_product_id": product_id, "mapping_status": "linked", "last_error": None, "updated_at": now}).eq("id", mapping_id).execute().data
            return {"success": True, "mapping": (changed or [None])[0], "message": "Product mapping linked."}
        if action in {"approve_dispatch", "reject_dispatch"}:
            dispatch_id = str(body.get("dispatch_id") or "").strip()
            if not UUID_RE.fullmatch(dispatch_id): raise HTTPException(status_code=400, detail="A valid dispatch ID is required.")
            dispatch = client.table("marketplace_supplier_order_dispatches").select("id,order_id,dispatch_status").eq("id", dispatch_id).maybe_single().execute().data
            if not dispatch: raise HTTPException(status_code=404, detail="Supplier dispatch not found.")
            if dispatch["dispatch_status"] != "awaiting_approval": raise HTTPException(status_code=409, detail="Only pending dispatches can be approved or rejected.")
            order = client.table("marketplace_orders").select("payment_status").eq("id", dispatch["order_id"]).single().execute().data
            approved = action == "approve_dispatch"
            if approved and order.get("payment_status") != "paid": raise HTTPException(status_code=409, detail="Customer payment must be verified before dispatch approval.")
            changed = client.table("marketplace_supplier_order_dispatches").update({
                "dispatch_status": "approved" if approved else "rejected", "approved_by": actor_id if approved else None,
                "approved_at": now if approved else None, "updated_at": now
            }).eq("id", dispatch_id).eq("dispatch_status", "awaiting_approval").execute().data
            if not changed: raise HTTPException(status_code=409, detail="Dispatch state changed; refresh and retry.")
            return {"success": True, "dispatch": changed[0], "message": "Dispatch approved; submission remains separate." if approved else "Dispatch rejected."}
        if action == "sync_account":
            account_id = str(body.get("supplier_account_id") or "").strip()
            if not UUID_RE.fullmatch(account_id):
                raise HTTPException(status_code=400, detail="A valid supplier account ID is required.")
            account = client.table("marketplace_supplier_accounts").select("*").eq("id", account_id).maybe_single().execute().data
            if not account:
                raise HTTPException(status_code=404, detail="Supplier account not found.")
            return await _supplier_sync_account(client, account)
        if action == "submit_approved_dispatch":
            dispatch_id = str(body.get("dispatch_id") or "").strip()
            if not UUID_RE.fullmatch(dispatch_id):
                raise HTTPException(status_code=400, detail="A valid dispatch ID is required.")
            return await _supplier_submit_dispatch(client, dispatch_id)
        if action == "save_credential":
            if role != "SUPER_ADMIN": raise HTTPException(status_code=403, detail="Only a SUPER_ADMIN can store supplier credentials.")
            secret_name = str(body.get("secret_name") or "").strip()
            secret_value = body.get("secret_value")
            if not re.fullmatch(r"marketplace_supplier_[a-z0-9_]{3,100}", secret_name) or not isinstance(secret_value, str) or len(secret_value) < 12 or len(secret_value) > 4096:
                raise HTTPException(status_code=400, detail="Valid Vault secret name and credential are required.")
            result = client.rpc("marketplace_supplier_store_secret", {"p_secret_name": secret_name, "p_secret_value": secret_value}).execute()
            account_id = str(body.get("supplier_account_id") or "").strip()
            if account_id:
                if not UUID_RE.fullmatch(account_id): raise HTTPException(status_code=400, detail="Invalid supplier account ID.")
                client.table("marketplace_supplier_accounts").update({"credential_secret_name": secret_name, "updated_at": now}).eq("id", account_id).execute()
            return {"success": True, "secret_name": secret_name, "secret_id": result.data, "message": "Credential stored in Vault; the secret value is never returned."}
        raise HTTPException(status_code=400, detail="Unsupported supplier mutation.")
    except HTTPException:
        raise
    except Exception as exc:
        print("Supplier administrator mutation failed:", action, str(exc))
        raise HTTPException(status_code=503, detail="Supplier administrator operation failed.")
