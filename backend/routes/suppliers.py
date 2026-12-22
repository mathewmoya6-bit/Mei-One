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
