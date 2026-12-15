import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import current_user
from config import get_settings
from services.mpesa import normalize_phone

router = APIRouter()

class ProviderSetupRequest(BaseModel):
    application_id: str
    phone_number: str

async def call_function(name: str, user: dict, payload: dict):
    s = get_settings()
    headers = {"Authorization": f"Bearer {user['_access_token']}", "apikey": s.supabase_anon_key, "Content-Type": "application/json", "Accept": "application/json"}
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(f"{s.supabase_url.rstrip('/')}/functions/v1/{name}", headers=headers, json=payload)
        try:
            data = response.json()
        except ValueError:
            data = {"success": False, "message": "Provider payment service returned an invalid response."}
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=response.status_code, content=data)
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Provider payment request timed out. Check payment status before retrying.")

@router.post("/setup-payment")
async def setup_payment(body: ProviderSetupRequest, user: dict = Depends(current_user)):
    phone = normalize_phone(body.phone_number)
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid Kenyan M-Pesa phone number.")
    import re
    if not re.fullmatch(r"[0-9a-f-]{36}", body.application_id, re.I):
        raise HTTPException(status_code=400, detail="A valid application_id is required.")
    return await call_function("provider-setup-mpesa-stkpush", user, {"application_id": body.application_id, "phone_number": phone})

@router.get("/status")
async def provider_status():
    return {"success": True, "service": "MEI One provider registration", "status": "ready", "paymentWorkflow": "Supabase provider setup STK compatibility route"}
