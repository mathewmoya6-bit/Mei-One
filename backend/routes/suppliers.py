import re
import secrets
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException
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
    if "/api/callbacks/" in callback:
        base = callback.split("/api/callbacks/", 1)[0]
    else:
        base = callback.rsplit("/", 1)[0]
    cfg["callback_url"] = base.rstrip("/") + "/api/callbacks/supplier"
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
