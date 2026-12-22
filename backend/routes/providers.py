import re
import secrets
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import current_user
from config import get_settings
from services.mpesa import provider_config, normalize_phone, validate_config, initiate_stk, confirmed_stk_failure
from supabase import create_client

router = APIRouter()
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)

class ProviderSetupRequest(BaseModel):
    application_id: str
    phone_number: str

def db():
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Supabase database is not configured.")
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

@router.post("/setup-payment")
async def setup_payment(body: ProviderSetupRequest, user: dict = Depends(current_user)):
    application_id = body.application_id.strip()
    phone = normalize_phone(body.phone_number)
    if not UUID_RE.fullmatch(application_id):
        raise HTTPException(status_code=400, detail="A valid application_id is required.")
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa phone number.")
    client = db()
    try:
        rows = client.table("partner_applications").select(
            "id,user_id,status,provider_package_code,provider_setup_fee_amount,provider_setup_fee_currency,provider_setup_payment_status"
        ).eq("id", application_id).eq("user_id", user["id"]).limit(1).execute().data or []
        if not rows:
            raise HTTPException(status_code=404, detail="Provider application not found.")
        app = rows[0]
        if app.get("status") != "awaiting_setup_payment" or app.get("provider_setup_payment_status") not in {"awaiting_payment", "failed"}:
            raise HTTPException(status_code=409, detail="Application is not awaiting setup payment.")
        amount = int(app.get("provider_setup_fee_amount") or 0)
        if app.get("provider_setup_fee_currency") != "KES" or amount <= 0:
            raise HTTPException(status_code=409, detail="The server-side provider setup fee is invalid.")
        active = client.table("provider_setup_payments").select("id,checkout_request_id").eq("application_id", application_id).in_("payment_status", ["pending", "processing"]).limit(1).execute().data or []
        if active:
            existing = active[0]
            failure = await confirmed_stk_failure(provider_config(), existing.get("checkout_request_id"))
            if failure:
                client.table("provider_setup_payments").update({
                    "payment_status": "failed", "result_code": failure["result_code"],
                    "result_description": failure["result_description"],
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", existing["id"]).in_("payment_status", ["pending", "processing"]).execute()
                client.table("partner_applications").update({
                    "provider_setup_payment_status": "failed", "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", application_id).eq("user_id", user["id"]).neq("provider_setup_payment_status", "paid").execute()
                active = client.table("provider_setup_payments").select("id").eq("application_id", application_id).in_("payment_status", ["pending", "processing"]).limit(1).execute().data or []
            if active:
                raise HTTPException(status_code=409, detail="An earlier provider STK checkout is still active with Safaricom. No duplicate prompt was sent; wait for the final result or callback.")
        reference = "PSET" + secrets.token_hex(4).upper()  # Safaricom AccountReference limit: 12 characters
        now = datetime.now(timezone.utc).isoformat()
        inserted = client.table("provider_setup_payments").insert({
            "application_id": application_id, "user_id": user["id"],
            "package_code": app["provider_package_code"], "amount": amount,
            "currency": "KES", "payment_status": "pending", "phone_number": phone,
            "account_reference": reference, "initiated_at": now
        }).execute().data or []
        if not inserted:
            raise RuntimeError("Provider payment attempt could not be recorded.")
        payment_id = inserted[0]["id"]
        try:
            cfg = provider_config()
            validate_config(cfg)
            if cfg["shortcode"] != "4095377":
                raise ValueError("Provider setup PayBill must be 4095377.")
            result = await initiate_stk(cfg, phone, amount, reference, "MEI One provider setup " + str(app.get("provider_package_code") or ""))
            checkout = result["checkout_request_id"]
            merchant = result["merchant_request_id"]
            # Safaricom has accepted the prompt. From this point onward, any
            # persistence failure is uncertain and must never release the
            # active-payment lock or tell the applicant to retry.
            try:
                client.table("provider_setup_payments").update({
                    "payment_status": "processing", "checkout_request_id": checkout,
                    "merchant_request_id": merchant, "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                linked = client.table("provider_setup_payments").select(
                    "id,payment_status,checkout_request_id,merchant_request_id"
                ).eq("id", payment_id).eq("payment_status", "processing").eq(
                    "checkout_request_id", checkout
                ).eq("merchant_request_id", merchant).limit(1).execute().data or []
                if not linked:
                    raise RuntimeError("STK accepted but its checkout reference could not be verified in the payment record.")
                client.table("partner_applications").update({
                    "provider_setup_payment_status": "pending", "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", application_id).eq("user_id", user["id"]).execute()
                app_status = client.table("partner_applications").select(
                    "id,provider_setup_payment_status"
                ).eq("id", application_id).eq("user_id", user["id"]).eq(
                    "provider_setup_payment_status", "pending"
                ).limit(1).execute().data or []
                if not app_status:
                    raise RuntimeError("STK accepted but application payment status could not be verified.")
            except Exception as persist_error:
                try:
                    client.table("provider_setup_payments").update({
                        "result_description": ("STK accepted; persistence requires reconciliation: " + str(persist_error))[:500],
                        "updated_at": datetime.now(timezone.utc).isoformat()
                    }).eq("id", payment_id).in_("payment_status", ["pending", "processing"]).execute()
                except Exception:
                    pass
                persist_error.uncertain = True
                raise
            return {"success": True, "message": "M-Pesa prompt sent. Enter your PIN, then refresh payment status.", "payment_id": payment_id, "amount": amount, "currency": "KES", "account_reference": reference, "checkout_request_id": checkout, "shortcode": cfg["shortcode"], "transaction_type": cfg["transaction_type"]}
        except Exception as exc:
            if getattr(exc, "stk_rejected", False) or (getattr(exc, "status_code", None) and 400 <= exc.status_code < 500):
                client.table("provider_setup_payments").update({
                    "payment_status": "failed", "result_description": str(exc)[:500],
                    "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                client.table("partner_applications").update({
                    "provider_setup_payment_status": "failed", "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", application_id).execute()
                raise HTTPException(status_code=502, detail="Safaricom rejected the STK request. You may safely retry.")
            if not getattr(exc, "uncertain", False):
                client.table("provider_setup_payments").update({
                    "payment_status": "failed", "result_description": "STK was not submitted: " + str(exc)[:400],
                    "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                client.table("partner_applications").update({
                    "provider_setup_payment_status": "failed", "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", application_id).execute()
                raise HTTPException(status_code=503, detail="STK was not submitted. Check payment configuration before retrying.")
            client.table("provider_setup_payments").update({
                "result_description": ("STK outcome uncertain: " + str(exc))[:500],
                "updated_at": datetime.now(timezone.utc).isoformat()
            }).eq("id", payment_id).execute()
            raise HTTPException(status_code=503, detail="STK outcome is uncertain. Do not retry until the payment is reconciled.")
    except HTTPException:
        raise
    except Exception as exc:
        print("Provider setup payment error:", str(exc))
        raise HTTPException(status_code=500, detail="Unable to initiate provider setup payment.")

@router.get("/status")
async def provider_status():
    return {"success": True, "service": "MEI One provider registration", "status": "ready", "paymentWorkflow": "Render FastAPI direct Daraja STK"}
