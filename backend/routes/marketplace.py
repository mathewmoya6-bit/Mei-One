import re
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import current_user, admin_roles
from config import get_settings
from services.mpesa import marketplace_config, normalize_phone, validate_config, get_access_token, submit_stk, confirmed_stk_failure
from supabase import create_client

router = APIRouter()
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)

class OrderPaymentRequest(BaseModel):
    checkout_id: str | None = None
    order_id: str | None = None
    phone_number: str | None = None
    phone: str | None = None
    customer_phone: str | None = None

class PaymentStatusRequest(BaseModel):
    checkout_id: str | None = None
    order_id: str | None = None

def db():
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Supabase database is not configured.")
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

def checkout_reference(body):
    value = (body.checkout_id or body.order_id or "").strip()
    if not UUID_RE.fullmatch(value):
        raise HTTPException(status_code=400, detail="A valid marketplace checkout reference is required.")
    return value

def owned_checkout(client, checkout_id, user_id):
    rows = client.table("marketplace_checkouts").select(
        "id,customer_user_id,total_amount,currency,payment_status,status,delivery_address,delivery_phone,created_at,updated_at"
    ).eq("id", checkout_id).eq("customer_user_id", user_id).limit(1).execute().data or []
    if not rows:
        # Backward compatibility: a legacy caller may supply a child order ID.
        orders = client.table("marketplace_orders").select("id,checkout_id").eq("id", checkout_id).eq("customer_user_id", user_id).limit(1).execute().data or []
        if orders and orders[0].get("checkout_id"):
            rows = client.table("marketplace_checkouts").select(
                "id,customer_user_id,total_amount,currency,payment_status,status,delivery_address,delivery_phone,created_at,updated_at"
            ).eq("id", orders[0]["checkout_id"]).eq("customer_user_id", user_id).limit(1).execute().data or []
    if not rows:
        raise HTTPException(status_code=404, detail="Marketplace checkout not found for this signed-in customer.")
    return rows[0]

def checkout_payment(client, checkout_id, user_id):
    rows = client.table("payments").select(
        "id,user_id,checkout_id,marketplace_order_id,amount,currency,payment_method,payment_status,transaction_reference,external_reference,mpesa_merchant_request_id,mpesa_phone,stk_attempted_at,paid_at,created_at,updated_at"
    ).eq("checkout_id", checkout_id).eq("user_id", user_id).eq("payment_method", "mpesa").order("created_at", desc=True).limit(1).execute().data or []
    if not rows:
        raise HTTPException(status_code=409, detail="The checkout has no M-Pesa payment record. Contact MEI One support; do not place another order.")
    return rows[0]

@router.post("/stk-push")
async def stk_push(body: OrderPaymentRequest, user: dict = Depends(current_user)):
    checkout_id = checkout_reference(body)
    phone = normalize_phone(body.phone_number or body.phone or body.customer_phone)
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa phone number.")
    client = db()
    try:
        checkout = owned_checkout(client, checkout_id, user["id"])
        if str(checkout.get("payment_status") or "").lower() == "paid":
            raise HTTPException(status_code=409, detail="This checkout has already been paid.")
        amount = float(checkout.get("total_amount") or 0)
        if checkout.get("currency") != "KES" or not amount.is_integer() or amount <= 0 or amount > 250000:
            raise HTTPException(status_code=409, detail="Checkout amount or currency is not eligible for M-Pesa.")
        payment = checkout_payment(client, checkout["id"], user["id"])
        if float(payment.get("amount") or 0) != amount or payment.get("currency") != "KES":
            raise HTTPException(status_code=409, detail="Checkout and payment amounts do not match. Contact MEI One support.")
        if payment.get("payment_status") == "paid":
            raise HTTPException(status_code=409, detail="This checkout has already been paid.")
        cfg = marketplace_config()
        validate_config(cfg)
        if cfg["shortcode"] != "4095377":
            raise ValueError("Marketplace PayBill must be 4095377.")

        status = str(payment.get("payment_status") or "").lower()
        external = str(payment.get("external_reference") or "")
        if status in {"pending", "processing"} and external and not external.startswith("STK_INIT:"):
            failed = await confirmed_stk_failure(cfg, external)
            if failed:
                client.table("payments").update({
                    "payment_status": "failed", "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
                status = "failed"
            else:
                raise HTTPException(status_code=409, detail="An earlier M-Pesa request is still active or awaiting Safaricom confirmation. No duplicate prompt was sent.")
        elif status in {"pending", "processing"} and external.startswith("STK_INIT:"):
            raise HTTPException(status_code=409, detail="A previous STK request is being reconciled. Do not retry or pay again yet.")

        # Atomically claim the existing checkout payment row. This preserves
        # the parent-checkout payment model and prevents duplicate STK prompts.
        now = datetime.now(timezone.utc).isoformat()
        claimed = client.table("payments").update({
            "payment_status": "processing",
            "external_reference": "STK_INIT:" + payment["id"],
            "mpesa_phone": phone,
            "stk_attempted_at": now,
            "updated_at": now,
        }).eq("id", payment["id"]).eq("user_id", user["id"]).in_("payment_status", ["pending", "failed", "cancelled"]).execute().data or []
        if not claimed:
            raise HTTPException(status_code=409, detail="This checkout already has an active payment attempt. Check its status before retrying.")

        submitted = False
        try:
            token = await get_access_token(cfg)
            submitted = True
            result = await submit_stk(
                cfg, token, phone, int(amount),
                str(checkout["id"])[:12],
                "MEI One Checkout " + str(checkout["id"])[:12]
            )
            daraja_checkout = result["checkout_request_id"]
            merchant = result["merchant_request_id"]
            linked = client.table("payments").update({
                "external_reference": daraja_checkout,
                "mpesa_merchant_request_id": merchant,
                "payment_status": "processing",
                "updated_at": datetime.now(timezone.utc).isoformat()
            }).eq("id", payment["id"]).eq("external_reference", "STK_INIT:" + payment["id"]).execute().data or []
            if not linked:
                raise RuntimeError("Safaricom accepted STK but its reference could not be linked; manual reconciliation is required.")

            queued = client.table("marketplace_mpesa_callback_inbox").select("payload").eq(
                "checkout_request_id", daraja_checkout
            ).is_("processed_at", "null").limit(1).execute().data or []
            if queued and queued[0].get("payload"):
                try:
                    from routes.callbacks import process_marketplace_callback
                    await process_marketplace_callback(queued[0]["payload"])
                except Exception as callback_error:
                    print("Queued marketplace callback remains pending reconciliation:", str(callback_error))

            return {
                "success": True,
                "message": "M-Pesa payment prompt sent. Check your phone and enter your PIN.",
                "checkout_id": checkout["id"],
                "order_id": checkout["id"],
                "payment_id": payment["id"],
                "checkout_request_id": daraja_checkout,
                "merchant_request_id": merchant,
                "phone_number": phone,
                "amount": int(amount),
                "currency": "KES",
                "transaction_type": "CustomerPayBillOnline"
            }
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            definite_rejection = bool(getattr(exc, "stk_rejected", False) or (status_code and 400 <= status_code < 500))
            if definite_rejection or not submitted:
                client.table("payments").update({
                    "payment_status": "failed",
                    "external_reference": None,
                    "updated_at": datetime.now(timezone.utc).isoformat()
                }).eq("id", payment["id"]).eq("external_reference", "STK_INIT:" + payment["id"]).execute()
                if definite_rejection:
                    raise HTTPException(status_code=502, detail="Safaricom rejected the STK request. The attempt was recorded as failed.")
                raise HTTPException(status_code=503, detail="STK was not submitted. Check payment configuration before retrying.")
            raise HTTPException(status_code=503, detail="The STK outcome is uncertain. Do not retry until the payment is reconciled.")
    except HTTPException:
        raise
    except Exception as exc:
        print("Marketplace checkout STK initiation error:", str(exc))
        if getattr(exc, "uncertain", False):
            raise HTTPException(status_code=503, detail="The STK outcome is uncertain. Do not retry until the payment is reconciled.")
        raise HTTPException(status_code=502, detail="Unable to initiate marketplace M-Pesa payment.")

@router.post("/payment-status")
async def payment_status(body: PaymentStatusRequest, user: dict = Depends(current_user)):
    checkout_id = checkout_reference(body)
    client = db()
    try:
        checkout = owned_checkout(client, checkout_id, user["id"])
        payment = checkout_payment(client, checkout["id"], user["id"])
        orders = client.table("marketplace_orders").select(
            "id,order_number,shop_id,order_status,payment_status,total_amount,currency,created_at"
        ).eq("checkout_id", checkout["id"]).eq("customer_user_id", user["id"]).order("created_at").execute().data or []
        status = str(payment.get("payment_status") or checkout.get("payment_status") or "unknown").lower()
        checkout_status = str(checkout.get("payment_status") or "").lower()
        mismatch = float(payment.get("amount") or 0) != float(checkout.get("total_amount") or 0) or payment.get("currency") != checkout.get("currency")
        paid_orders = bool(orders) and all(str(o.get("payment_status") or "").lower() == "paid" for o in orders)
        reconcile = mismatch or (status == "paid" and (checkout_status != "paid" or not paid_orders))
        public_status = "unknown" if reconcile else ("paid" if status == "paid" and checkout_status == "paid" and paid_orders else status)
        active = public_status in {"pending", "processing"} and bool(payment.get("stk_attempted_at")) and bool(payment.get("external_reference"))
        can_retry = not reconcile and checkout_status != "paid" and not active and (status in {"failed", "cancelled"} or (status == "pending" and not payment.get("stk_attempted_at") and not payment.get("external_reference")))
        message = (
            "Payment requires verification. Contact MEI One support and do not pay again." if reconcile
            else "Payment confirmed." if public_status == "paid"
            else "M-Pesa payment is being processed." if public_status == "processing"
            else "Payment request is awaiting confirmation." if public_status == "pending"
            else "Payment attempt was unsuccessful." if public_status in {"failed", "cancelled"}
            else "Payment status is not yet available."
        )
        order_summary = {
            "id": checkout["id"],
            "order_number": orders[0].get("order_number") if orders else "MEI-" + checkout["id"][:8].upper(),
            "total_amount": checkout.get("total_amount"),
            "currency": checkout.get("currency"),
            "payment_status": checkout_status,
            "order_status": checkout.get("status"),
            "created_at": checkout.get("created_at"),
            "orders": orders
        }
        return {
            "success": True,
            "order": order_summary,
            "payment": {
                "status": public_status,
                "order_payment_status": checkout_status,
                "latest_attempt_status": status,
                "payment_method": "mpesa",
                "amount": payment.get("amount"),
                "currency": payment.get("currency"),
                "receipt_number": payment.get("transaction_reference") if public_status == "paid" else None,
                "paid_at": payment.get("paid_at") if public_status == "paid" else None,
                "attempt_created_at": payment.get("created_at"),
                "can_retry": can_retry,
                "reconciliation_required": reconcile,
                "reconciliation_reason": "checkout_payment_mismatch" if reconcile else None,
                "message": message
            },
            "checked_at": datetime.now(timezone.utc).isoformat()
        }
    except HTTPException:
        raise
    except Exception as exc:
        print("Marketplace checkout payment status error:", str(exc))
        raise HTTPException(status_code=500, detail="Unable to check marketplace checkout payment status.")

@router.post("/test-checkout")
async def create_kes1_test_checkout(
    body: OrderPaymentRequest,
    admin: dict = Depends(admin_roles("SUPER_ADMIN")),
):
    """Create a one-off KES 1 no-goods order and send its STK prompt to verify callbacks."""
    phone = normalize_phone(body.phone_number or body.phone or body.customer_phone)
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa phone number.")
    client = db()
    try:
        created = client.rpc("mei_create_marketplace_test_checkout", {
            "p_customer_user_id": admin["user_id"],
            "p_delivery_phone": phone,
        }).execute().data
        if not isinstance(created, dict) or created.get("success") is not True:
            raise RuntimeError("Temporary test checkout could not be created.")
        checkout_id = str(created["checkout_id"])
        result = await stk_push(
            OrderPaymentRequest(checkout_id=checkout_id, phone_number=phone),
            {"id": admin["user_id"]},
        )
        return {
            **result,
            "test_only": True,
            "order_number": created.get("order_number"),
            "notice": "KES 1 test order only. No goods or delivery are included.",
        }
    except HTTPException:
        raise
    except Exception as exc:
        print("Marketplace KES 1 test checkout error:", str(exc))
        raise HTTPException(status_code=502, detail="Unable to create the temporary KES 1 test checkout.")

@router.get("/status")
async def marketplace_status():
    return {
        "success": True,
        "service": "MEI One marketplace API",
        "status": "ready",
        "paymentMethods": ["mpesa"],
        "shortcode": "4095377",
        "transactionType": "CustomerPayBillOnline",
        "paymentWorkflow": "Render FastAPI direct Daraja STK using parent marketplace checkout"
    }
