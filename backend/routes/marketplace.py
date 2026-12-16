import re
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import current_user
from config import get_settings
from services.mpesa import marketplace_config, normalize_phone, validate_config, initiate_stk
from supabase import create_client

router = APIRouter()
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)

class OrderPaymentRequest(BaseModel):
    order_id: str
    phone_number: str | None = None
    phone: str | None = None
    customer_phone: str | None = None

class PaymentStatusRequest(BaseModel):
    order_id: str

def db():
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Supabase database is not configured.")
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

@router.post("/stk-push")
async def stk_push(body: OrderPaymentRequest, user: dict = Depends(current_user)):
    order_id = body.order_id.strip()
    phone = normalize_phone(body.phone_number or body.phone or body.customer_phone)
    if not UUID_RE.fullmatch(order_id):
        raise HTTPException(status_code=400, detail="A valid marketplace order ID is required.")
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa phone number.")
    client = db()
    try:
        orders = client.table("marketplace_orders").select("id,order_number,customer_user_id,total_amount,currency,payment_status,order_status").eq("id", order_id).eq("customer_user_id", user["id"]).limit(1).execute().data or []
        if not orders:
            raise HTTPException(status_code=404, detail="Order not found.")
        order = orders[0]
        if str(order.get("order_status") or "").lower() in {"cancelled","canceled","void","voided"}:
            raise HTTPException(status_code=409, detail="This order has been cancelled.")
        if str(order.get("payment_status") or "").lower() == "paid":
            raise HTTPException(status_code=409, detail="This order has already been paid.")
        amount = float(order.get("total_amount") or 0)
        if order.get("currency") != "KES" or not amount.is_integer() or amount <= 0 or amount > 250000:
            raise HTTPException(status_code=409, detail="Order amount or currency is not eligible for M-Pesa.")
        active = client.table("payments").select("id").eq("marketplace_order_id", order_id).eq("user_id", user["id"]).eq("payment_method", "mpesa").in_("payment_status", ["pending","processing"]).limit(1).execute().data or []
        if active:
            raise HTTPException(status_code=409, detail="An M-Pesa payment is already active. Check its status before retrying.")
        cfg = marketplace_config()
        validate_config(cfg)
        if cfg["shortcode"] != "4095377":
            raise ValueError("Marketplace PayBill must be 4095377.")
        reference = str(order.get("order_number") or order_id)[:12]
        result = await initiate_stk(cfg, phone, int(amount), reference, "MEI One Order " + reference)
        checkout = result["checkout_request_id"]
        merchant = result["merchant_request_id"]
        now = datetime.now(timezone.utc).isoformat()
        inserted = client.table("payments").insert({
            "marketplace_order_id": order_id, "user_id": user["id"], "amount": int(amount),
            "currency": "KES", "payment_method": "mpesa", "payment_status": "processing",
            "external_reference": checkout, "mpesa_merchant_request_id": merchant,
            "mpesa_phone": phone, "stk_attempted_at": now, "updated_at": now
        }).execute().data or []
        if not inserted:
            raise RuntimeError("STK was sent but the payment record could not be saved. Do not retry; contact support.")
        return {"success": True, "message": "M-Pesa payment prompt sent. Check your phone and enter your PIN.", "order_id": order_id, "order_number": order.get("order_number"), "payment_id": inserted[0]["id"], "checkout_request_id": checkout, "merchant_request_id": merchant, "phone_number": phone, "amount": int(amount), "currency": "KES", "transaction_type": "CustomerPayBillOnline"}
    except HTTPException:
        raise
    except Exception as exc:
        print("Marketplace STK initiation error:", str(exc))
        if getattr(exc, "uncertain", False):
            raise HTTPException(status_code=503, detail="The STK outcome is uncertain. Do not retry until the payment is reconciled.")
        raise HTTPException(status_code=502, detail="Unable to initiate marketplace M-Pesa payment.")

@router.post("/payment-status")
async def payment_status(body: PaymentStatusRequest, user: dict = Depends(current_user)):
    order_id = body.order_id.strip()
    if not UUID_RE.fullmatch(order_id):
        raise HTTPException(status_code=400, detail="A valid marketplace order ID is required.")
    client = db()
    try:
        orders = client.table("marketplace_orders").select("id,order_number,customer_user_id,total_amount,currency,payment_status,order_status,created_at,updated_at").eq("id", order_id).eq("customer_user_id", user["id"]).limit(1).execute().data or []
        if not orders:
            raise HTTPException(status_code=404, detail="Order not found.")
        order = orders[0]
        attempts = client.table("payments").select("id,amount,currency,payment_method,payment_status,transaction_reference,paid_at,created_at,updated_at").eq("marketplace_order_id", order_id).eq("user_id", user["id"]).eq("payment_method", "mpesa").order("created_at", desc=True).limit(20).execute().data or []
        latest = attempts[0] if attempts else None
        order_status = str(order.get("payment_status") or "").lower()
        attempt_status = str(latest.get("payment_status") or "unknown").lower() if latest else "unknown"
        paid_count = sum(1 for x in attempts if str(x.get("payment_status") or "").lower() == "paid")
        mismatch = bool(latest and (float(latest.get("amount") or 0) != float(order.get("total_amount") or 0) or latest.get("currency") != order.get("currency")))
        cancelled = str(order.get("order_status") or "").lower() in {"cancelled","canceled","void","voided"}
        reconcile = paid_count > 1 or (order_status == "paid" and attempt_status != "paid") or (attempt_status == "paid" and order_status != "paid") or mismatch or (cancelled and (order_status == "paid" or attempt_status == "paid"))
        public_status = "unknown" if reconcile else (attempt_status if latest else "pending")
        if order_status == "paid" and attempt_status == "paid" and not reconcile:
            public_status = "paid"
        active = any(str(x.get("payment_status") or "").lower() in {"pending","processing"} for x in attempts)
        can_retry = not cancelled and not reconcile and order_status != "paid" and paid_count == 0 and not active and (not latest or attempt_status in {"failed","cancelled","unknown"})
        message = "Payment requires verification. Contact MEI One support and do not pay again." if reconcile else ("Payment confirmed." if public_status == "paid" else "M-Pesa payment is being processed." if public_status == "processing" else "Payment request is awaiting confirmation." if public_status == "pending" else "Payment attempt was unsuccessful." if public_status == "failed" else "Payment status is not yet available.")
        verified_paid = public_status == "paid" and not cancelled and latest and latest.get("transaction_reference")
        return {"success": True, "order": order, "payment": {"status":public_status,"order_payment_status":order_status,"latest_attempt_status":attempt_status,"payment_method":"mpesa","amount":latest.get("amount") if latest else None,"currency":latest.get("currency") if latest else order.get("currency"),"receipt_number":latest.get("transaction_reference") if verified_paid else None,"paid_at":latest.get("paid_at") if verified_paid else None,"attempt_created_at":latest.get("created_at") if latest else None,"can_retry":can_retry,"reconciliation_required":reconcile,"reconciliation_reason":"payment_or_order_mismatch" if reconcile else None,"message":message},"checked_at":datetime.now(timezone.utc).isoformat()}
    except HTTPException:
        raise
    except Exception as exc:
        print("Marketplace payment status error:", str(exc))
        raise HTTPException(status_code=500, detail="Unable to check payment status.")

@router.get("/status")
async def marketplace_status():
    return {"success": True, "service": "MEI One marketplace API", "status": "ready", "paymentMethods": ["mpesa"], "shortcode": "4095377", "transactionType": "CustomerPayBillOnline", "paymentWorkflow": "Render FastAPI direct Daraja STK"}
