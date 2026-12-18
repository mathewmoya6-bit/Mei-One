import re
import secrets
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import current_admin
from config import get_settings
from services.mpesa import main_config, normalize_phone, get_access_token, submit_stk, confirmed_stk_failure
from supabase import create_client
from supabase import Client

router = APIRouter()
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)

class SetupPaymentRequest(BaseModel):
    shop_id: str

class MpesaNumberRequest(BaseModel):
    shop_id: str
    mpesa_phone: str

def db() -> Client:
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Supabase database is not configured.")
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

@router.post("/setup-payment")
async def setup_payment(body: SetupPaymentRequest, admin: dict = Depends(current_admin)):
    shop_id = body.shop_id.strip()
    if not UUID_RE.fullmatch(shop_id):
        raise HTTPException(status_code=400, detail="A valid shop_id is required.")
    client = db()
    try:
        found = client.table("marketplace_shops").select("id,owner_user_id,shop_name,shop_type,category,status,mpesa_phone").eq("id", shop_id).limit(1).execute().data or []
        if not found:
            raise HTTPException(status_code=404, detail="Shop not found.")
        shop = found[0]
        status_value = str(shop.get("status") or "").lower()
        if status_value not in {"pending", "failed_payment", "approved"}:
            raise HTTPException(status_code=409, detail=f"Shop is not eligible for setup payment from its current status: {shop.get('status')}")
        profile = client.table("profiles").select("phone").eq("id", shop["owner_user_id"]).limit(1).execute().data or []
        profile_phone = profile[0].get("phone") if profile else None
        phone = normalize_phone(shop.get("mpesa_phone")) or normalize_phone(profile_phone)
        if not phone:
            raise HTTPException(status_code=422, detail="The shop M-Pesa number and account phone are missing or invalid. Update the separate M-Pesa number in Marketplace Administration.")
        kind = f"{shop.get('shop_type') or ''} {shop.get('category') or ''}".lower()
        amount = 2500 if re.search(r"business|supplier|wholesale|both", kind) else 1000
        active = client.table("marketplace_shop_setup_payments").select("id,payment_status,account_reference,checkout_request_id,callback_payload").eq("shop_id", shop_id).in_("payment_status", ["pending", "processing"]).order("created_at", desc=True).limit(1).execute().data or []
        if active:
            existing = active[0]
            failure = await confirmed_stk_failure(main_config(), existing.get("checkout_request_id"))
            if failure:
                previous = existing.get("callback_payload") if isinstance(existing.get("callback_payload"), dict) else {}
                prior_status = previous.get("mei_previous_shop_status")
                if prior_status not in {"pending", "failed_payment", "approved"}:
                    prior_status = "pending"
                client.table("marketplace_shop_setup_payments").update({
                    "payment_status": "failed",
                    "result_code": failure["result_code"],
                    "result_description": failure["result_description"],
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", existing["id"]).in_("payment_status", ["pending", "processing"]).execute()
                client.table("marketplace_shops").update({
                    "status": prior_status, "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", shop_id).eq("status", "awaiting_payment").execute()
                active = client.table("marketplace_shop_setup_payments").select("id").eq("shop_id", shop_id).in_("payment_status", ["pending", "processing"]).limit(1).execute().data or []
            if active:
                raise HTTPException(status_code=409, detail="An earlier STK checkout is still active with Safaricom. No duplicate prompt was sent; wait for the Safaricom result or callback.")
        reference = "MSHOP" + secrets.token_hex(4).upper()[:7]
        now = datetime.now(timezone.utc).isoformat()
        inserted = client.table("marketplace_shop_setup_payments").insert({
            "shop_id": shop_id,
            "owner_user_id": shop["owner_user_id"],
            "amount": amount,
            "currency": "KES",
            "payment_status": "pending",
            "phone_number": phone,
            "account_reference": reference,
            "initiated_at": now,
            "callback_payload": {"mei_previous_shop_status": status_value},
        }).execute().data or []
        if not inserted:
            raise RuntimeError("Payment attempt could not be recorded.")
        payment_id = inserted[0]["id"]
        # The atomic finalizer approves only shops in awaiting_payment.
        # Preserve the original state with the payment for safe failure recovery.
        original_shop_status = status_value
        client.table("marketplace_shops").update({"status": "awaiting_payment", "updated_at": now}).eq("id", shop_id).eq("status", original_shop_status).execute()
        status_update = client.table("marketplace_shops").select("id,status").eq("id", shop_id).eq("status", "awaiting_payment").limit(1).execute().data or []
        if not status_update:
            client.table("marketplace_shop_setup_payments").update({
                "payment_status": "failed",
                "result_description": "Shop status changed before payment initiation; no STK was submitted.",
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", payment_id).eq("payment_status", "pending").execute()
            raise HTTPException(status_code=409, detail="Shop status changed. Refresh the shop record before starting payment.")

        stk_started = False
        try:
            # OAuth is completed before the STK request is submitted.
            # Once submitted, ambiguous network outcomes remain pending for reconciliation.
            cfg = main_config()
            access_token = await get_access_token(cfg)
            stk_started = True
            result = await submit_stk(cfg, access_token, phone, amount, reference, "MEI One shop registration/setup")
            checkout = result["checkout_request_id"]
            merchant = result["merchant_request_id"]
            client.table("marketplace_shop_setup_payments").update({
                "payment_status": "processing",
                "checkout_request_id": checkout,
                "merchant_request_id": merchant,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", payment_id).execute()

            # Safaricom can callback before the checkout ID is linked to the payment row.
            queued = client.table("marketplace_shop_mpesa_callback_inbox").select("payload").eq("checkout_request_id", checkout).is_("processed_at", "null").limit(1).execute().data or []
            if queued and queued[0].get("payload"):
                from routes.callbacks import process_shop_callback
                await process_shop_callback(queued[0]["payload"])

            return {
                "success": True,
                "message": "Safaricom accepted the STK request. Check the registered M-Pesa phone and complete the prompt.",
                "amount": amount,
                "currency": "KES",
                "phone": phone,
                "reference": reference,
                "checkout_request_id": checkout,
                "payment_status": "processing",
            }
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            # A definite 4xx rejection means Daraja did not issue a checkout ID.
            # Timeouts and 5xx responses remain pending because the outcome may be uncertain.
            if (status_code and 400 <= status_code < 500) or getattr(exc, "stk_rejected", False):
                client.table("marketplace_shop_setup_payments").update({
                    "payment_status": "failed",
                    "result_description": str(exc)[:500],
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                client.table("marketplace_shops").update({"status": status_value, "updated_at": datetime.now(timezone.utc).isoformat()}).eq("id", shop_id).eq("status", "awaiting_payment").execute()
                raise HTTPException(status_code=502, detail="Safaricom rejected the STK request. No checkout reference was issued; the attempt has been recorded as failed.")
            if not stk_started:
                client.table("marketplace_shop_setup_payments").update({
                    "payment_status": "failed",
                    "result_description": "STK was not submitted: " + str(exc)[:400],
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", payment_id).eq("payment_status", "pending").execute()
                client.table("marketplace_shops").update({"status": status_value, "updated_at": datetime.now(timezone.utc).isoformat()}).eq("id", shop_id).eq("status", "awaiting_payment").execute()
                raise HTTPException(status_code=503, detail="STK was not submitted. Check backend configuration before retrying.")
            # No checkout ID means no confirmation; retain pending and prevent duplicate prompts.
            client.table("marketplace_shop_setup_payments").update({
                "result_description": ("STK outcome uncertain: " + str(exc))[:500],
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", payment_id).eq("payment_status", "pending").execute()
            raise HTTPException(status_code=503, detail="The STK outcome is uncertain. Do not retry; reconcile this payment attempt first.")
    except HTTPException:
        raise
    except Exception as exc:
        print("Shop setup payment failed:", str(exc))
        raise HTTPException(status_code=500, detail="Unable to process shop setup payment.")

@router.patch("/mpesa-number")
async def update_mpesa_number(body: MpesaNumberRequest, admin: dict = Depends(current_admin)):
    shop_id = body.shop_id.strip()
    phone = normalize_phone(body.mpesa_phone)
    if not UUID_RE.fullmatch(shop_id):
        raise HTTPException(status_code=400, detail="A valid shop_id is required.")
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa number, for example 0712345678 or 254712345678.")
    try:
        client = db()
        client.table("marketplace_shops").update({"mpesa_phone": phone, "updated_at": datetime.now(timezone.utc).isoformat()}).eq("id", shop_id).execute()
        result = client.table("marketplace_shops").select("id,shop_name,phone,mpesa_phone").eq("id", shop_id).limit(1).execute().data or []
        if not result:
            raise HTTPException(status_code=404, detail="Shop not found.")
        if normalize_phone(result[0].get("mpesa_phone")) != phone:
            raise HTTPException(status_code=500, detail="M-Pesa number update could not be verified.")
        return {"success": True, "message": "Separate M-Pesa number saved. The shop contact number was not changed.", "mpesa_phone": result[0].get("mpesa_phone")}
    except HTTPException:
        raise
    except Exception as exc:
        print("Shop M-Pesa number update failed:", str(exc))
        raise HTTPException(status_code=500, detail="Could not save the M-Pesa number.")

@router.get("/status")
async def shop_status():
    return {"success": True, "service": "MEI One shop registration", "status": "ready", "paymentWorkflow": "Render FastAPI direct Daraja STK"}
