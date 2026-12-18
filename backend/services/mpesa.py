import base64
from datetime import datetime
from zoneinfo import ZoneInfo
import httpx
from config import get_settings

def normalize_phone(value: str | None) -> str | None:
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    if digits.startswith("0"):
        digits = "254" + digits[1:]
    elif digits.startswith(("7", "1")):
        digits = "254" + digits
    return digits if len(digits) == 12 and digits.startswith(("2547", "2541")) else None

def daraja_timestamp() -> str:
    return datetime.now(ZoneInfo("Africa/Nairobi")).strftime("%Y%m%d%H%M%S")

def main_config() -> dict:
    s = get_settings()
    return {"consumer_key": s.mpesa_consumer_key, "consumer_secret": s.mpesa_consumer_secret, "passkey": s.mpesa_passkey, "shortcode": s.mpesa_shortcode, "environment": s.mpesa_env.lower(), "callback_url": s.mpesa_callback_url, "transaction_type": "CustomerPayBillOnline"}

def marketplace_config() -> dict:
    cfg = main_config()
    s = get_settings()
    cfg["callback_url"] = s.mpesa_marketplace_callback_url or cfg["callback_url"].rsplit("/api/callbacks/", 1)[0] + "/api/callbacks/marketplace"
    return cfg

def provider_config() -> dict:
    s = get_settings()
    main = main_config()
    return {
        "consumer_key": s.provider_setup_mpesa_consumer_key or main["consumer_key"],
        "consumer_secret": s.provider_setup_mpesa_consumer_secret or main["consumer_secret"],
        "passkey": s.provider_setup_mpesa_passkey or main["passkey"],
        "shortcode": s.provider_setup_mpesa_shortcode or main["shortcode"],
        "environment": (s.provider_setup_mpesa_environment or main["environment"]).lower(),
        "callback_url": s.provider_setup_mpesa_callback_url or main["callback_url"].rsplit("/api/callbacks/", 1)[0] + "/api/callbacks/provider",
        "transaction_type": s.provider_setup_mpesa_transaction_type or "CustomerPayBillOnline",
    }

def validate_config(cfg: dict) -> None:
    for key in ("consumer_key", "consumer_secret", "passkey", "shortcode", "environment", "callback_url"):
        if not str(cfg.get(key) or "").strip():
            raise ValueError(f"Missing M-Pesa configuration: {key}")
    if cfg["environment"] not in {"production", "sandbox"}:
        raise ValueError("MPESA_ENV must be production or sandbox")
    if not str(cfg["shortcode"]).isdigit() or not 5 <= len(str(cfg["shortcode"])) <= 7:
        raise ValueError("Invalid M-Pesa shortcode")
    if cfg["transaction_type"] != "CustomerPayBillOnline":
        raise ValueError("Transaction type must be CustomerPayBillOnline")
    if not str(cfg["callback_url"]).startswith("https://"):
        raise ValueError("M-Pesa callback URL must use HTTPS")

def base_url(cfg: dict) -> str:
    return "https://api.safaricom.co.ke" if cfg["environment"] == "production" else "https://sandbox.safaricom.co.ke"

async def request_json(url: str, *, method: str = "GET", headers: dict | None = None, json_body: dict | None = None, timeout: float = 20) -> dict:
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.request(method, url, headers=headers, json=json_body)
        try:
            data = response.json()
        except ValueError:
            data = {"errorMessage": response.text[:500]}
        if not response.is_success:
            error = RuntimeError(f"Safaricom HTTP {response.status_code}: {data.get('errorMessage') or data.get('error') or 'request rejected'}")
            error.status_code = response.status_code
            error.provider_response = data
            raise error
        return data
    except httpx.TimeoutException as exc:
        error = RuntimeError("Daraja request timed out; the request outcome may be uncertain.")
        error.uncertain = True
        raise error from exc
    except httpx.HTTPError as exc:
        error = RuntimeError("Could not connect to Safaricom; reconcile before retrying.")
        error.uncertain = True
        raise error from exc

async def get_access_token(cfg: dict) -> str:
    validate_config(cfg)
    raw = f"{cfg['consumer_key']}:{cfg['consumer_secret']}".encode()
    authorization = "Basic " + base64.b64encode(raw).decode()
    data = await request_json(base_url(cfg) + "/oauth/v1/generate?grant_type=client_credentials", headers={"Authorization": authorization, "Accept": "application/json"})
    token = str(data.get("access_token") or "").strip()
    if not token:
        raise RuntimeError("Safaricom did not return an OAuth access token.")
    return token

async def submit_stk(cfg: dict, token: str, phone: str, amount: int, reference: str, description: str) -> dict:
    normalized = normalize_phone(phone)
    if not normalized:
        raise ValueError("A valid Kenyan M-Pesa phone number is required.")
    if not isinstance(amount, int) or amount <= 0:
        raise ValueError("Amount must be a positive whole number.")
    if not reference or len(reference) > 12:
        raise ValueError("Account reference must be 1 to 12 characters.")
    timestamp = daraja_timestamp()
    password = base64.b64encode(f"{cfg['shortcode']}{cfg['passkey']}{timestamp}".encode()).decode()
    payload = {"BusinessShortCode": cfg["shortcode"], "Password": password, "Timestamp": timestamp, "TransactionType": "CustomerPayBillOnline", "Amount": amount, "PartyA": normalized, "PartyB": cfg["shortcode"], "PhoneNumber": normalized, "CallBackURL": cfg["callback_url"], "AccountReference": reference, "TransactionDesc": description[:100]}
    result = await request_json(base_url(cfg) + "/mpesa/stkpush/v1/processrequest", method="POST", headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json"}, json_body=payload, timeout=30)
    checkout = str(result.get("CheckoutRequestID") or "").strip()
    merchant = str(result.get("MerchantRequestID") or "").strip()
    if str(result.get("ResponseCode")) != "0" or not checkout or not merchant:
        error = RuntimeError(str(result.get("ResponseDescription") or "Safaricom did not accept the STK request."))
        error.stk_rejected = True
        raise error
    return {"checkout_request_id": checkout, "merchant_request_id": merchant, "response": result, "phone": normalized}

async def initiate_stk(cfg: dict, phone: str, amount: int, reference: str, description: str) -> dict:
    token = await get_access_token(cfg)
    return await submit_stk(cfg, token, phone, amount, reference, description)

async def confirmed_stk_failure(cfg: dict, checkout_id: str | None) -> dict | None:
    """Return a definitive Daraja failure; never release a lock for 4999/unknown/success."""
    checkout = str(checkout_id or "").strip()
    if not checkout:
        return None
    try:
        result = await stk_query(cfg, checkout)
        if str(result.get("CheckoutRequestID") or "").strip() != checkout:
            return None
        if str(result.get("ResponseCode")) != "0":
            return None
        try:
            result_code = int(result.get("ResultCode"))
        except (TypeError, ValueError):
            return None
        if result_code in {0, 4999}:
            return None
        return {
            "result_code": str(result_code),
            "result_description": str(result.get("ResultDesc") or "Safaricom confirmed the STK attempt failed.")[:500],
        }
    except Exception as exc:
        # A failed/ambiguous status query must leave the active attempt locked.
        print("Daraja STK reconciliation deferred:", str(exc)[:300])
        return None


async def stk_query(cfg: dict, checkout_id: str) -> dict:
    token = await get_access_token(cfg)
    timestamp = daraja_timestamp()
    password = base64.b64encode(f"{cfg['shortcode']}{cfg['passkey']}{timestamp}".encode()).decode()
    return await request_json(base_url(cfg) + "/mpesa/stkpushquery/v1/query", method="POST", headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"}, json_body={"BusinessShortCode": cfg["shortcode"], "Password": password, "Timestamp": timestamp, "CheckoutRequestID": checkout_id}, timeout=25)
