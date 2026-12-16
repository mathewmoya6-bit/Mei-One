from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from auth import admin_roles
from services.mpesa import main_config, provider_config, validate_config, get_access_token

router = APIRouter()
admin_only = admin_roles("SUPER_ADMIN", "ADMIN")

def summary(cfg: dict) -> dict:
    return {
        "configured": all(bool(cfg.get(k)) for k in ("consumer_key", "consumer_secret", "passkey", "shortcode", "environment", "callback_url")),
        "environment": cfg.get("environment") or "not configured",
        "shortcode": cfg.get("shortcode") or "not configured",
        "transactionType": cfg.get("transaction_type"),
        "callbackUrlConfigured": bool(cfg.get("callback_url")),
        "credentialsPresent": {"consumerKey": bool(cfg.get("consumer_key")), "consumerSecret": bool(cfg.get("consumer_secret")), "passkey": bool(cfg.get("passkey"))},
    }

class ConnectionTestRequest(BaseModel):
    service: str = "shop"

@router.get("/status")
async def mpesa_status(admin: dict = Depends(admin_only)):
    return {"success": True, "application": "MEI One", "paymentGateway": "Safaricom Daraja", "shortcode": "4095377", "services": {"shopAndMarketplace": summary(main_config()), "providerSetup": summary(provider_config())}}

@router.post("/connection-test")
async def connection_test(body: ConnectionTestRequest, admin: dict = Depends(admin_only)):
    service = body.service.strip().lower()
    cfg = main_config() if service in {"shop", "marketplace"} else provider_config() if service == "provider" else None
    if cfg is None:
        raise HTTPException(status_code=400, detail="Service must be shop, marketplace or provider.")
    try:
        validate_config(cfg)
        if service in {"shop", "marketplace"} and cfg["shortcode"] != "4095377":
            raise ValueError("The configured PayBill must be 4095377.")
        token = await get_access_token(cfg)
        return {"success": True, "message": "Daraja OAuth connection successful.", "service": service, "environment": cfg["environment"], "shortcode": cfg["shortcode"], "transactionType": cfg["transaction_type"], "authenticated": bool(token), "stkInitiated": False}
    except Exception as exc:
        print("Daraja connection test failed:", str(exc))
        raise HTTPException(status_code=503, detail="Daraja connection test failed. Check the Render M-Pesa environment variables and Daraja credentials.")
