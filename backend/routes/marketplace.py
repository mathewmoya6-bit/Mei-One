import re
import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import current_user
from config import get_settings

router = APIRouter()
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)

class OrderPaymentRequest(BaseModel):
    order_id: str
    phone_number: str | None = None
    phone: str | None = None
    customer_phone: str | None = None

class PaymentStatusRequest(BaseModel):
    order_id: str

async def call_function(name: str, user: dict, payload: dict):
    s = get_settings()
    headers = {"Authorization": f"Bearer {user['_access_token']}", "apikey": s.supabase_anon_key, "Content-Type": "application/json", "Accept": "application/json"}
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(f"{s.supabase_url.rstrip('/')}/functions/v1/{name}", headers=headers, json=payload)
        try:
            data = response.json()
        except ValueError:
            data = {"success": False, "error": "Marketplace payment service returned an invalid response."}
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=response.status_code, content=data)
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Payment request timed out. Check payment status before retrying.")

@router.post("/stk-push")
async def stk_push(body: OrderPaymentRequest, user: dict = Depends(current_user)):
    if not UUID_RE.fullmatch(body.order_id.strip()):
        raise HTTPException(status_code=400, detail="A valid marketplace order ID is required.")
    phone = body.phone_number or body.phone or body.customer_phone
    if not phone:
        raise HTTPException(status_code=400, detail="An M-Pesa phone number is required.")
    return await call_function("marketplace-mpesa-stkpush", user, {"order_id": body.order_id, "phone_number": phone})

@router.post("/payment-status")
async def payment_status(body: PaymentStatusRequest, user: dict = Depends(current_user)):
    if not UUID_RE.fullmatch(body.order_id.strip()):
        raise HTTPException(status_code=400, detail="A valid marketplace order ID is required.")
    return await call_function("marketplace-mpesa-status", user, {"order_id": body.order_id})

@router.get("/status")
async def marketplace_status():
    return {"success": True, "service": "MEI One marketplace API", "status": "ready", "paymentMethods": ["mpesa"], "shortcode": "4095377", "transactionType": "CustomerPayBillOnline", "endpoints": {"stkPush": "POST /api/marketplace/stk-push", "paymentStatus": "POST /api/marketplace/payment-status"}}
