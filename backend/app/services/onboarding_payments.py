from __future__ import annotations

import base64
import re
import uuid
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

import httpx
from fastapi import HTTPException

from app.core.config import get_settings


class PaymentServiceError(RuntimeError):
    pass


def normalize_ke_phone(value: Any) -> str | None:
    digits = re.sub(r"\\D", "", str(value or ""))
    if digits.startswith("0"):
        digits = "254" + digits[1:]
    elif digits.startswith(("7", "1")):
        digits = "254" + digits
    return digits if re.fullmatch(r"254[17]\\d{8}", digits) else None


def daraja_timestamp() -> str:
    return datetime.now(ZoneInfo("Africa/Nairobi")).strftime("%Y%m%d%H%M%S")


class SupabaseRest:
    def __init__(self) -> None:
        self.settings = get_settings()
        if not self.settings.supabase_url or not self.settings.supabase_service_role_key:
            raise PaymentServiceError("Supabase service credentials are not configured")
        self.base = self.settings.supabase_url.rstrip("/")
        self.headers = {
            "apikey": self.settings.supabase_service_role_key,
            "Authorization": f"Bearer {self.settings.supabase_service_role_key}",
            "Content-Type": "application/json",
        }

    async def request(self, method: str, path: str, *, params: dict | None = None,
                      payload: Any = None, prefer: str | None = None) -> Any:
        headers = dict(self.headers)
        if prefer:
            headers["Prefer"] = prefer
        async with httpx.AsyncClient(timeout=25.0) as client:
            response = await client.request(
                method, f"{self.base}/rest/v1/{path}", headers=headers,
                params=params, json=payload,
            )
        if response.status_code >= 400:
            detail = "Supabase database request failed"
            try:
                body = response.json()
                detail = str(body.get("message") or body.get("details") or detail)
            except ValueError:
                pass
            raise PaymentServiceError(detail[:350])
        if not response.content:
            return None
        return response.json()

    async def rows(self, table: str, params: dict) -> list[dict]:
        return await self.request("GET", table, params=params) or []

    async def insert(self, table: str, payload: dict) -> dict:
        rows = await self.request("POST", table, payload=payload, prefer="return=representation")
        if not rows:
            raise PaymentServiceError(f"Could not create {table} record")
        return rows[0]

    async def update(self, table: str, filters: dict, payload: dict) -> list[dict]:
        return await self.request("PATCH", table, params=filters, payload=payload,
                                  prefer="return=representation") or []

    async def rpc(self, name: str, payload: dict) -> Any:
        return await self.request("POST", f"rpc/{name}", payload=payload)


async def authenticate_user(access_token: str) -> dict:
    settings = get_settings()
    if not settings.supabase_url or not settings.supabase_anon_key:
        raise HTTPException(503, "Authentication service is not configured")
    async with httpx.AsyncClient(timeout=15.0) as client:
        response = await client.get(
            f"{settings.supabase_url.rstrip('/')}/auth/v1/user",
            headers={"apikey": settings.supabase_anon_key,
                     "Authorization": f"Bearer {access_token}"},
        )
    if response.status_code != 200:
        raise HTTPException(401, "Invalid or expired sign-in session")
    return response.json()


async def require_admin(access_token: str) -> None:
    settings = get_settings()
    async with httpx.AsyncClient(timeout=15.0) as client:
        response = await client.post(
            f"{settings.supabase_url.rstrip('/')}/rest/v1/rpc/is_admin",
            headers={"apikey": settings.supabase_anon_key,
                     "Authorization": f"Bearer {access_token}",
                     "Content-Type": "application/json"},
            json={},
        )
    if response.status_code != 200 or response.json() is not True:
        raise HTTPException(403, "Administrator access required")


async def daraja_request(path: str, payload: dict | None = None) -> dict:
    settings = get_settings()
    if not settings.mpesa_configured:
        raise PaymentServiceError("Production M-Pesa credentials are not configured")
    credentials = base64.b64encode(
        f"{settings.mpesa_consumer_key}:{settings.mpesa_consumer_secret}".encode()
    ).decode()
    async with httpx.AsyncClient(timeout=25.0) as client:
        token_response = await client.get(
            f"{settings.daraja_base_url}/oauth/v1/generate?grant_type=client_credentials",
            headers={"Authorization": f"Basic {credentials}", "Accept": "application/json"},
        )
        if token_response.status_code != 200:
            raise PaymentServiceError(f"Safaricom OAuth failed (HTTP {token_response.status_code})")
        token = token_response.json().get("access_token")
        if not token:
            raise PaymentServiceError("Safaricom did not return an access token")
        response = await client.post(
            f"{settings.daraja_base_url}{path}",
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json=payload or {},
        )
    try:
        body = response.json()
    except ValueError as exc:
        raise PaymentServiceError("Safaricom returned an invalid response") from exc
    if response.status_code >= 400:
        raise PaymentServiceError(f"Safaricom rejected the request (HTTP {response.status_code})")
    return body


def _callback_url(kind: str) -> str:
    base = get_settings().mpesa_callback_base_url.rstrip("/")
    if not base.startswith("https://"):
        raise PaymentServiceError("MPESA_CALLBACK_BASE_URL must be an HTTPS public base URL")
    return f"{base}/api/v1/payments/mpesa/callback/{kind}"


async def initiate_setup_payment(kind: str, entity_id: str, access_token: str,
                                 phone_override: str | None = None) -> dict:
    user = await authenticate_user(access_token)
    user_id = user["id"]
    db = SupabaseRest()
    now = datetime.now(ZoneInfo("UTC")).isoformat()

    if kind == "shop":
        await require_admin(access_token)
        shops = await db.rows("marketplace_shops", {
            "select": "id,owner_user_id,shop_type,category,status",
            "id": f"eq.{entity_id}", "limit": "1",
        })
        if not shops:
            raise HTTPException(404, "Shop not found")
        shop = shops[0]
        if shop["status"] not in {"pending", "failed_payment"}:
            raise HTTPException(409, f"Shop is not eligible for setup payment ({shop['status']})")
        profiles = await db.rows("profiles", {
            "select": "phone", "id": f"eq.{shop['owner_user_id']}", "limit": "1",
        })
        phone = normalize_ke_phone((profiles[0].get("phone") if profiles else None))
        text = f"{shop.get('shop_type', '')} {shop.get('category', '')}".lower()
        amount = 2500 if any(word in text for word in ("business", "supplier", "wholesale")) else 1000
        table, owner_key, owner_id = "marketplace_shop_setup_payments", "owner_user_id", shop["owner_user_id"]
        entity_key = "shop_id"
    elif kind == "supplier":
        apps = await db.rows("marketplace_supplier_applications", {
            "select": "id,applicant_user_id,contact_phone,application_status,setup_fee_amount,setup_fee_currency,setup_payment_status",
            "id": f"eq.{entity_id}", "applicant_user_id": f"eq.{user_id}", "limit": "1",
        })
        if not apps:
            raise HTTPException(404, "Supplier application not found")
        app = apps[0]
        if app["application_status"] not in {"awaiting_payment", "failed_payment"} or app["setup_payment_status"] not in {"awaiting_payment", "failed"}:
            raise HTTPException(409, "Supplier application is not awaiting setup payment")
        amount = int(float(app["setup_fee_amount"] or 0))
        if app["setup_fee_currency"] != "KES" or amount != 2500:
            raise HTTPException(409, "Supplier setup fee must be KES 2,500")
        phone = normalize_ke_phone(phone_override or app.get("contact_phone"))
        table, owner_key, owner_id = "marketplace_supplier_setup_payments", "applicant_user_id", user_id
        entity_key = "application_id"
        await db.update("marketplace_supplier_applications", {"id": f"eq.{entity_id}"}, {"setup_payment_status": "pending", "updated_at": now})
    else:
        apps = await db.rows("partner_applications", {
            "select": "id,user_id,status,provider_package_code,provider_setup_fee_amount,provider_setup_fee_currency,provider_setup_payment_status,phone",
            "id": f"eq.{entity_id}", "user_id": f"eq.{user_id}", "limit": "1",
        })
        if not apps:
            raise HTTPException(404, "Professional application not found")
        app = apps[0]
        if app["status"] != "awaiting_setup_payment" or app["provider_setup_payment_status"] not in {"awaiting_payment", "failed"}:
            raise HTTPException(409, "Professional application is not awaiting setup payment")
        amount = int(float(app["provider_setup_fee_amount"] or 0))
        if app["provider_setup_fee_currency"] != "KES" or amount <= 0:
            raise HTTPException(409, "Invalid server-side professional setup fee")
        phone = normalize_ke_phone(phone_override or app.get("phone"))
        table, owner_key, owner_id = "provider_setup_payments", "user_id", user_id
        entity_key = "application_id"

    if not phone:
        raise HTTPException(422, "A valid registered Kenyan phone number is required")
    active = await db.rows(table, {
        "select": "id,payment_status", entity_key: f"eq.{entity_id}",
        "payment_status": "in.(pending,processing)", "limit": "1",
    })
    if active:
        raise HTTPException(409, "An STK payment is already active. Reconcile it before retrying.")

    reference = ("MSHOP" if kind == "shop" else "MSUP" if kind == "supplier" else "PSET") + uuid.uuid4().hex[:12].upper()
    record = {
        entity_key: entity_id, owner_key: owner_id, "amount": amount, "currency": "KES",
        "payment_status": "pending", "phone_number": phone, "account_reference": reference,
        "initiated_at": now,
    }
    if kind == "professional":
        record["package_code"] = app["provider_package_code"]
    payment = await db.insert(table, record)
    if kind == "shop":
        changed = await db.update("marketplace_shops", {"id": f"eq.{entity_id}", "status": "in.(pending,failed_payment)"}, {"status": "awaiting_payment", "updated_at": now})
        if not changed:
            await db.update(table, {"id": f"eq.{payment['id']}"}, {"payment_status": "failed", "result_description": "Shop status changed before STK initiation", "updated_at": now})
            raise HTTPException(409, "Shop status changed; refresh the application before initiating payment")

    settings = get_settings()
    stamp = daraja_timestamp()
    password = base64.b64encode(
        f"{settings.mpesa_shortcode}{settings.mpesa_passkey}{stamp}".encode()
    ).decode()
    try:
        result = await daraja_request("/mpesa/stkpush/v1/processrequest", {
            "BusinessShortCode": settings.mpesa_shortcode, "Password": password, "Timestamp": stamp,
            "TransactionType": "CustomerPayBillOnline", "Amount": amount, "PartyA": phone,
            "PartyB": settings.mpesa_shortcode, "PhoneNumber": phone,
            "CallBackURL": _callback_url(kind), "AccountReference": reference,
            "TransactionDesc": f"MEI One {kind} setup",
        })
    except Exception as exc:
        # A timeout or lost response can occur after Safaricom accepted the STK.
        # Keep the attempt open so the caller cannot accidentally send a duplicate.
        raise HTTPException(503, "STK outcome is uncertain. Do not retry; reconcile this payment reference first.") from exc

    checkout = str(result.get("CheckoutRequestID") or "").strip()
    merchant = str(result.get("MerchantRequestID") or "").strip()
    if str(result.get("ResponseCode")) != "0":
        await db.update(table, {"id": f"eq.{payment['id']}", "payment_status": "eq.pending"},
                        {"payment_status": "failed", "result_code": str(result.get("ResponseCode") or ""),
                         "result_description": str(result.get("ResponseDescription") or "STK rejected")[:450], "updated_at": now})
        if kind == "shop":
            await db.update("marketplace_shops", {"id": f"eq.{entity_id}", "status": "eq.awaiting_payment"}, {"status": "pending", "updated_at": now})
        elif kind == "supplier":
            await db.update("marketplace_supplier_applications", {"id": f"eq.{entity_id}"}, {"setup_payment_status": "failed", "application_status": "failed_payment", "updated_at": now})
        else:
            await db.update("partner_applications", {"id": f"eq.{entity_id}"}, {"provider_setup_payment_status": "failed", "updated_at": now})
        raise HTTPException(502, "Safaricom rejected the STK request; the attempt is closed and can safely be retried")
    if not checkout or not merchant:
        raise HTTPException(503, "Safaricom accepted the request but returned incomplete references. Do not retry; reconcile this payment.")

    saved = await db.update(table, {"id": f"eq.{payment['id']}"}, {
        "payment_status": "processing", "checkout_request_id": checkout,
        "merchant_request_id": merchant, "updated_at": now,
    })
    if not saved:
        raise HTTPException(503, "Safaricom accepted the STK prompt but its reference was not saved. Do not retry; contact support.")
    inbox_table = {"shop": "marketplace_shop_mpesa_callback_inbox",
                   "supplier": "marketplace_supplier_mpesa_callback_inbox"}.get(kind)
    if inbox_table:
        early = await db.rows(inbox_table, {
            "select": "payload", "checkout_request_id": f"eq.{checkout}",
            "processed_at": "is.null", "limit": "1",
        })
        if early and isinstance(early[0].get("payload"), dict):
            try:
                await process_mpesa_callback(kind, early[0]["payload"])
            except Exception:
                # The callback remains available for the reconciliation worker.
                pass
    return {"success": True, "message": "STK prompt accepted by Safaricom", "amount": amount,
            "currency": "KES", "phone": phone, "reference": reference,
            "payment_status": "processing"}


async def process_mpesa_callback(kind: str, payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise HTTPException(400, "Invalid callback payload")
    callback = (payload.get("Body") or {}).get("stkCallback") if isinstance(payload.get("Body"), dict) else None
    if not isinstance(callback, dict):
        raise HTTPException(400, "Invalid Safaricom callback")
    checkout = str(callback.get("CheckoutRequestID") or "").strip()
    merchant = str(callback.get("MerchantRequestID") or "").strip()
    if len(checkout) < 5 or not merchant:
        raise HTTPException(400, "Invalid checkout reference")
    db = SupabaseRest()
    table = {"shop": "marketplace_shop_setup_payments",
             "supplier": "marketplace_supplier_setup_payments",
             "professional": "provider_setup_payments"}[kind]
    rows = await db.rows(table, {"select": "*", "checkout_request_id": f"eq.{checkout}", "limit": "1"})
    if not rows:
        inbox = {"shop": "marketplace_shop_mpesa_callback_inbox",
                 "supplier": "marketplace_supplier_mpesa_callback_inbox"}.get(kind)
        if inbox:
            await db.request("POST", inbox, payload={
                "checkout_request_id": checkout, "payload": payload,
                "last_error": "Callback arrived before checkout reference was saved",
            }, prefer="resolution=merge-duplicates,return=minimal")
            return {"ResultCode": 0, "ResultDesc": "Callback queued for reconciliation"}
        raise HTTPException(503, "Payment reference not yet available; callback requires reconciliation")
    payment = rows[0]
    if payment.get("merchant_request_id") != merchant:
        raise HTTPException(409, "Merchant request reference mismatch")
    if payment.get("payment_status") == "paid":
        return {"ResultCode": 0, "ResultDesc": "Already processed"}

    settings = get_settings()
    stamp = daraja_timestamp()
    password = base64.b64encode(
        f"{settings.mpesa_shortcode}{settings.mpesa_passkey}{stamp}".encode()
    ).decode()
    verified = await daraja_request("/mpesa/stkpushquery/v1/query", {
        "BusinessShortCode": settings.mpesa_shortcode, "Password": password,
        "Timestamp": stamp, "CheckoutRequestID": checkout,
    })
    if str(verified.get("ResponseCode")) != "0" or str(verified.get("CheckoutRequestID")) != checkout:
        raise HTTPException(503, "Safaricom has not confirmed this checkout")
    if verified.get("MerchantRequestID") and verified["MerchantRequestID"] != merchant:
        raise HTTPException(409, "Safaricom merchant reference mismatch")
    result_code = verified.get("ResultCode")
    if result_code is None:
        raise HTTPException(503, "Safaricom has not returned a final payment result")
    now = datetime.now(ZoneInfo("UTC")).isoformat()
    if int(result_code) != 0:
        await db.update(table, {"id": f"eq.{payment['id']}", "payment_status": "in.(pending,processing)"}, {
            "payment_status": "failed", "result_code": str(result_code),
            "result_description": str(verified.get("ResultDesc") or callback.get("ResultDesc") or "")[:450],
            "callback_payload": payload, "updated_at": now,
        })
        if kind == "shop":
            await db.update("marketplace_shops", {"id": f"eq.{payment['shop_id']}", "status": "eq.awaiting_payment"}, {"status": "pending", "updated_at": now})
        elif kind == "supplier":
            await db.update("marketplace_supplier_applications", {"id": f"eq.{payment['application_id']}"}, {"setup_payment_status": "failed", "application_status": "failed_payment", "updated_at": now})
        else:
            await db.update("partner_applications", {"id": f"eq.{payment['application_id']}"}, {"provider_setup_payment_status": "failed", "updated_at": now})
        inbox_table = {"shop": "marketplace_shop_mpesa_callback_inbox",
                       "supplier": "marketplace_supplier_mpesa_callback_inbox"}.get(kind)
        if inbox_table:
            await db.update(inbox_table, {"checkout_request_id": f"eq.{checkout}"}, {
                "processed_at": now, "last_error": None,
            })
        return {"ResultCode": 0, "ResultDesc": "Verified unsuccessful payment recorded"}

    items = ((callback.get("CallbackMetadata") or {}).get("Item") or [])
    values: dict[str, Any] = {}
    for item in items:
        if isinstance(item, dict) and item.get("Name") in {"Amount", "MpesaReceiptNumber", "PhoneNumber"}:
            values[item["Name"]] = item.get("Value")
    amount = values.get("Amount")
    receipt = str(values.get("MpesaReceiptNumber") or "").upper()
    payer = normalize_ke_phone(values.get("PhoneNumber"))
    expected_phone = normalize_ke_phone(payment.get("phone_number"))
    if float(amount or 0) != float(payment["amount"]) or payment.get("currency") != "KES":
        raise HTTPException(409, "Verified amount or currency does not match payment")
    if not re.fullmatch(r"[A-Z0-9]{6,20}", receipt):
        raise HTTPException(409, "Safaricom receipt is missing or invalid")
    if not payer or payer != expected_phone:
        raise HTTPException(409, "Payer phone does not match the stored payment")

    rpc = {"shop": "finalize_marketplace_shop_setup_payment",
           "supplier": "finalize_marketplace_supplier_setup_payment",
           "professional": "finalize_provider_setup_payment"}[kind]
    final = await db.rpc(rpc, {
        "p_checkout_request_id": checkout, "p_receipt": receipt,
        "p_verified_amount": float(payment["amount"]), "p_merchant_request_id": merchant,
    })
    if not isinstance(final, dict) or final.get("success") is not True:
        raise HTTPException(503, "Verified payment could not be finalized; reconciliation required")
    await db.update(table, {"id": f"eq.{payment['id']}"}, {
        "callback_payload": payload, "updated_at": now,
    })
    inbox_table = {"shop": "marketplace_shop_mpesa_callback_inbox",
                   "supplier": "marketplace_supplier_mpesa_callback_inbox"}.get(kind)
    if inbox_table:
        await db.update(inbox_table, {"checkout_request_id": f"eq.{checkout}"}, {
            "processed_at": now, "last_error": None,
        })
    return {"ResultCode": 0, "ResultDesc": "Payment verified and setup activated"}
