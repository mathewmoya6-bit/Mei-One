import re
from datetime import datetime, timezone
from fastapi import APIRouter, Request, HTTPException, Depends
from auth import current_admin
from config import get_settings
from services.mpesa import main_config, marketplace_config, provider_config, stk_query, normalize_phone
from supabase import create_client

router = APIRouter()
MAX_BODY_BYTES = 64 * 1024

def db():
    s = get_settings()
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

def clean(value) -> str:
    return str(value).strip() if value is not None else ""

def original_shop_status(payment_payload):
    if not isinstance(payment_payload, dict):
        return "pending"
    value = payment_payload.get("mei_previous_shop_status")
    return value if value in {"pending", "failed_payment", "approved"} else "pending"

def metadata(items, name):
    if not isinstance(items, list):
        return None
    matches = [item.get("Value") for item in items if isinstance(item, dict) and clean(item.get("Name")).lower() == name.lower()]
    return matches[0] if len(matches) == 1 else None

async def process_shop_callback(payload: dict):
    if not isinstance(payload, dict) or not isinstance(payload.get("Body"), dict) or not isinstance(payload["Body"].get("stkCallback"), dict):
        raise ValueError("Invalid Safaricom STK callback.")
    callback = payload["Body"]["stkCallback"]
    checkout = clean(callback.get("CheckoutRequestID"))
    merchant = clean(callback.get("MerchantRequestID"))
    if not 5 <= len(checkout) <= 128 or not re.fullmatch(r"[A-Za-z0-9_-]+", checkout):
        raise ValueError("Invalid checkout request ID.")
    client = db()
    rows = client.table("marketplace_shop_setup_payments").select("id,shop_id,owner_user_id,amount,currency,phone_number,payment_status,checkout_request_id,merchant_request_id,callback_payload").eq("checkout_request_id", checkout).limit(1).execute().data or []
    if not rows:
        client.table("marketplace_shop_mpesa_callback_inbox").upsert({
            "checkout_request_id": checkout,
            "payload": payload,
            "received_at": datetime.now(timezone.utc).isoformat(),
            "last_error": "Waiting for STK request reference to be linked",
        }, on_conflict="checkout_request_id").execute()
        return {"queued": True}
    payment = rows[0]
    if not payment.get("merchant_request_id") or merchant != payment["merchant_request_id"]:
        raise ValueError("Merchant request ID mismatch.")
    verified = await stk_query(marketplace_config(), checkout)
    if clean(verified.get("CheckoutRequestID")) != checkout or str(verified.get("ResponseCode")) != "0":
        raise ValueError("Safaricom STK Query has not confirmed this checkout.")
    if verified.get("MerchantRequestID") and clean(verified.get("MerchantRequestID")) != merchant:
        raise ValueError("Safaricom merchant request ID mismatch.")
    result_code = verified.get("ResultCode")
    try:
        result_code = int(result_code)
    except (TypeError, ValueError):
        raise ValueError("Safaricom has not returned a final payment result.")
    now = datetime.now(timezone.utc).isoformat()
    # Safaricom code 4999 means the STK transaction is still processing.
    # It is not a final decline/cancellation: retain the active payment lock
    # and keep the shop in awaiting_payment until a final Daraja result arrives.
    if result_code == 4999:
        raise ValueError("Safaricom STK transaction is still processing; retain payment as processing.")
    if result_code != 0:
        if payment.get("payment_status") in {"pending", "processing"}:
            previous = payment.get("callback_payload") if isinstance(payment.get("callback_payload"), dict) else {}
            original_status = original_shop_status(previous)
            client.table("marketplace_shop_setup_payments").update({
                "payment_status": "failed",
                "result_code": str(result_code),
                "result_description": clean(verified.get("ResultDesc") or callback.get("ResultDesc")),
                "callback_payload": {**previous, "safaricom_callback": payload},
                "updated_at": now,
            }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
            client.table("marketplace_shops").update({"status": original_status, "updated_at": now}).eq("id", payment["shop_id"]).eq("status", "awaiting_payment").execute()
        client.table("marketplace_shop_mpesa_callback_inbox").update({"processed_at": now, "processing_attempts": 1, "last_error": None}).eq("checkout_request_id", checkout).execute()
        return {"acknowledged": True}
    items = callback.get("CallbackMetadata", {}).get("Item") if isinstance(callback.get("CallbackMetadata"), dict) else None
    amount_value = metadata(items, "Amount")
    try:
        amount = int(float(amount_value))
    except (TypeError, ValueError):
        raise ValueError("Callback amount is missing or invalid.")
    receipt = clean(metadata(items, "MpesaReceiptNumber")).upper()
    payer = normalize_phone(metadata(items, "PhoneNumber"))
    if amount != int(float(payment["amount"])) or payment.get("currency") != "KES" or not re.fullmatch(r"[A-Z0-9]{6,20}", receipt):
        raise ValueError("Callback amount, currency or receipt does not match payment.")
    if not payer or payer != normalize_phone(payment.get("phone_number")):
        raise ValueError("Callback payer does not match the registered M-Pesa phone.")
    # Re-check the current fee against the shop classification before approval.
    # This prevents an older/underpriced checkout from approving a higher-fee shop.
    shop_rows = client.table("marketplace_shops").select("id,shop_type,category").eq("id", payment["shop_id"]).limit(1).execute().data or []
    if not shop_rows:
        raise ValueError("Shop record is missing; successful payment requires reconciliation.")
    shop_kind = f"{shop_rows[0].get('shop_type') or ''} {shop_rows[0].get('category') or ''}".lower()
    expected_amount = 2500 if re.search(r"business|supplier|wholesale|both", shop_kind) else 1000
    if amount != expected_amount:
        raise ValueError("Verified payment does not match the current shop setup fee; approval is held for reconciliation.")
    finalized = client.rpc("finalize_marketplace_shop_setup_payment", {
        "p_checkout_request_id": checkout,
        "p_receipt": receipt,
        "p_verified_amount": amount,
        "p_merchant_request_id": merchant,
    }).execute().data
    if not isinstance(finalized, dict) or finalized.get("success") is not True:
        raise RuntimeError("Atomic shop payment finalization failed.")
    previous = payment.get("callback_payload") if isinstance(payment.get("callback_payload"), dict) else {}
    client.table("marketplace_shop_setup_payments").update({"callback_payload": {**previous, "safaricom_callback": payload}}).eq("id", payment["id"]).execute()
    client.table("marketplace_shop_mpesa_callback_inbox").update({"processed_at": now, "processing_attempts": 1, "last_error": None}).eq("checkout_request_id", checkout).execute()
    return {"acknowledged": True}

def validate_callback(payload: dict) -> str:
    if not isinstance(payload, dict) or not isinstance(payload.get("Body"), dict) or not isinstance(payload["Body"].get("stkCallback"), dict):
        raise ValueError("Invalid Safaricom STK callback.")
    callback = payload["Body"]["stkCallback"]
    checkout = clean(callback.get("CheckoutRequestID"))
    try:
        result_code = int(callback.get("ResultCode"))
    except (TypeError, ValueError):
        raise ValueError("Invalid Safaricom callback result code.")
    if not 5 <= len(checkout) <= 128 or not re.fullmatch(r"[A-Za-z0-9_-]+", checkout):
        raise ValueError("Invalid checkout request ID.")
    return checkout

async def read_callback(request: Request) -> dict:
    raw = await request.body()
    if len(raw) > MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail="Callback payload is too large.")
    try:
        payload = await request.json()
        validate_callback(payload)
        return payload
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid Safaricom STK callback.") from exc

async def forward_edge(function_name: str, payload: dict):
    s = get_settings()
    if not s.supabase_url:
        raise HTTPException(status_code=503, detail="Supabase callback service is not configured.")
    import httpx
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            response = await client.post(f"{s.supabase_url.rstrip('/')}/functions/v1/{function_name}", json=payload)
        return response.status_code, response.json()
    except Exception as exc:
        print("Legacy callback forward failed:", function_name, str(exc))
        raise HTTPException(status_code=503, detail="Payment callback processing is temporarily unavailable.")

@router.post("/shop")
async def shop_callback(request: Request):
    raw = await request.body()
    if len(raw) > MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail="Callback payload is too large.")
    try:
        payload = await request.json()
        await process_shop_callback(payload)
        return {"ResultCode": 0, "ResultDesc": "Acknowledged"}
    except Exception as exc:
        print("Shop callback requires reconciliation:", str(exc))
        raise HTTPException(status_code=503, detail="Payment verification pending.")

async def process_provider_callback(payload: dict):
    callback = payload["Body"]["stkCallback"]
    checkout = clean(callback.get("CheckoutRequestID"))
    merchant = clean(callback.get("MerchantRequestID"))
    client = db()
    rows = client.table("provider_setup_payments").select("id,application_id,user_id,amount,currency,payment_status,phone_number,merchant_request_id").eq("checkout_request_id", checkout).limit(1).execute().data or []
    if not rows: raise ValueError("Provider setup payment not found.")
    payment = rows[0]
    if not merchant or merchant != payment.get("merchant_request_id"): raise ValueError("Provider merchant request ID mismatch.")
    verified = await stk_query(provider_config(), checkout)
    if clean(verified.get("CheckoutRequestID")) != checkout or str(verified.get("ResponseCode")) != "0": raise ValueError("Safaricom has not confirmed this checkout.")
    if verified.get("MerchantRequestID") and clean(verified.get("MerchantRequestID")) != merchant: raise ValueError("Safaricom merchant request ID mismatch.")
    try: result_code = int(verified.get("ResultCode"))
    except (TypeError, ValueError): raise ValueError("Safaricom has not returned a final payment result.")
    now = datetime.now(timezone.utc).isoformat()
    # Daraja 4999 means the checkout is still processing, not a final failure.
    # Keep the payment lock and application pending so a later verified success
    # can be finalized automatically without issuing a duplicate STK prompt.
    if result_code == 4999:
        client.table("provider_setup_payments").update({
            "payment_status": "processing",
            "result_code": "4999",
            "result_description": clean(verified.get("ResultDesc") or callback.get("ResultDesc"))[:500],
            "callback_payload": payload,
            "updated_at": now,
        }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
        client.table("partner_applications").update({
            "provider_setup_payment_status": "pending",
            "updated_at": now,
        }).eq("id", payment["application_id"]).eq("user_id", payment["user_id"]).neq("provider_setup_payment_status", "paid").execute()
        raise ValueError("Safaricom STK transaction is still processing; keep payment pending for reconciliation.")
    if result_code != 0:
        if payment.get("payment_status") in {"pending", "processing"}:
            client.table("provider_setup_payments").update({"payment_status":"failed","result_code":str(result_code),"result_description":clean(verified.get("ResultDesc") or callback.get("ResultDesc")),"callback_payload":payload,"updated_at":now}).eq("id",payment["id"]).in_("payment_status",["pending","processing"]).execute()
            client.table("partner_applications").update({"provider_setup_payment_status":"failed","updated_at":now}).eq("id",payment["application_id"]).eq("user_id",payment["user_id"]).neq("provider_setup_payment_status","paid").execute()
        return {"acknowledged": True}
    items = callback.get("CallbackMetadata", {}).get("Item") if isinstance(callback.get("CallbackMetadata"), dict) else None
    try: amount = int(float(metadata(items, "Amount")))
    except (TypeError, ValueError): raise ValueError("Provider callback amount is invalid.")
    receipt = clean(metadata(items, "MpesaReceiptNumber")).upper()
    payer = normalize_phone(metadata(items, "PhoneNumber"))
    if amount != int(float(payment["amount"])) or payment.get("currency") != "KES": raise ValueError("Provider amount or currency mismatch.")
    if not re.fullmatch(r"[A-Z0-9]{6,20}", receipt): raise ValueError("Invalid provider receipt.")
    if not payer or payer != normalize_phone(payment.get("phone_number")): raise ValueError("Provider payer is missing or does not match the registered payment phone.")
    result = client.rpc("finalize_provider_setup_payment", {"p_checkout_request_id":checkout,"p_receipt":receipt,"p_verified_amount":amount,"p_merchant_request_id":merchant}).execute().data
    if not isinstance(result, dict) or result.get("success") is not True: raise RuntimeError("Atomic provider payment finalization failed.")
    client.table("provider_setup_payments").update({"callback_payload":payload,"updated_at":now}).eq("id",payment["id"]).execute()
    return {"acknowledged": True}

@router.post("/provider")
async def provider_callback(request: Request):
    payload = await read_callback(request)
    try:
        await process_provider_callback(payload)
        return {"ResultCode":0,"ResultDesc":"Acknowledged"}
    except Exception as exc:
        print("Provider callback requires reconciliation:", str(exc))
        raise HTTPException(status_code=503, detail="Provider payment verification pending.")

async def process_supplier_callback(payload: dict):
    callback = payload["Body"]["stkCallback"]
    checkout = clean(callback.get("CheckoutRequestID"))
    merchant = clean(callback.get("MerchantRequestID"))
    if not checkout or not merchant:
        raise ValueError("Supplier callback references are incomplete.")

    client = db()
    rows = client.table("marketplace_supplier_setup_payments").select(
        "id,application_id,applicant_user_id,amount,currency,payment_status,phone_number,merchant_request_id"
    ).eq("checkout_request_id", checkout).limit(1).execute().data or []
    if not rows:
        client.table("marketplace_supplier_mpesa_callback_inbox").upsert({
            "checkout_request_id": checkout,
            "payload": payload,
            "received_at": datetime.now(timezone.utc).isoformat(),
            "last_error": "Waiting for supplier STK checkout reference to be linked to payment",
        }, on_conflict="checkout_request_id").execute()
        return {"acknowledged": True, "queued": True}

    payment = rows[0]
    if payment.get("merchant_request_id") != merchant:
        raise ValueError("Supplier merchant request ID mismatch.")
    if payment.get("payment_status") == "paid":
        return {"acknowledged": True, "payment_status": "paid"}
    if payment.get("payment_status") not in {"pending", "processing"}:
        return {"acknowledged": True, "payment_status": payment.get("payment_status")}

    verified = await stk_query(main_config(), checkout)
    if clean(verified.get("CheckoutRequestID")) != checkout or str(verified.get("ResponseCode")) != "0":
        raise ValueError("Safaricom has not confirmed the supplier checkout.")
    if verified.get("MerchantRequestID") and clean(verified.get("MerchantRequestID")) != merchant:
        raise ValueError("Safaricom supplier merchant request ID mismatch.")
    try:
        result_code = int(verified.get("ResultCode"))
    except (TypeError, ValueError):
        raise ValueError("Safaricom has not returned a final supplier payment result.")

    now = datetime.now(timezone.utc).isoformat()
    if result_code == 4999:
        client.table("marketplace_supplier_setup_payments").update({
            "payment_status": "processing",
            "result_code": "4999",
            "result_description": clean(verified.get("ResultDesc") or callback.get("ResultDesc"))[:500],
            "callback_payload": payload,
            "updated_at": now,
        }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
        client.table("marketplace_supplier_applications").update({
            "application_status": "awaiting_payment",
            "setup_payment_status": "pending",
            "updated_at": now,
        }).eq("id", payment["application_id"]).eq(
            "applicant_user_id", payment["applicant_user_id"]
        ).neq("setup_payment_status", "paid").execute()
        raise ValueError("Safaricom supplier STK transaction is still processing; retain the payment lock.")

    if result_code != 0:
        client.table("marketplace_supplier_setup_payments").update({
            "payment_status": "failed",
            "result_code": str(result_code),
            "result_description": clean(verified.get("ResultDesc") or callback.get("ResultDesc"))[:500],
            "callback_payload": payload,
            "updated_at": now,
        }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
        client.table("marketplace_supplier_applications").update({
            "application_status": "failed_payment",
            "setup_payment_status": "failed",
            "updated_at": now,
        }).eq("id", payment["application_id"]).eq(
            "applicant_user_id", payment["applicant_user_id"]
        ).neq("setup_payment_status", "paid").execute()
        client.table("marketplace_supplier_mpesa_callback_inbox").update({
            "processed_at": now,
            "last_error": None,
        }).eq("checkout_request_id", checkout).execute()
        return {"acknowledged": True, "payment_status": "failed"}

    items = callback.get("CallbackMetadata", {}).get("Item") if isinstance(callback.get("CallbackMetadata"), dict) else None
    try:
        amount = int(float(metadata(items, "Amount")))
    except (TypeError, ValueError):
        raise ValueError("Supplier callback amount is invalid.")
    receipt = clean(metadata(items, "MpesaReceiptNumber")).upper()
    payer = normalize_phone(metadata(items, "PhoneNumber"))
    if amount != int(float(payment["amount"])) or payment.get("currency") != "KES":
        raise ValueError("Supplier callback amount or currency mismatch.")
    if not re.fullmatch(r"[A-Z0-9]{6,20}", receipt):
        raise ValueError("Supplier M-Pesa receipt is invalid.")
    if not payer or payer != normalize_phone(payment.get("phone_number")):
        raise ValueError("Supplier callback payer does not match the registered M-Pesa phone.")

    finalized = client.rpc("finalize_marketplace_supplier_setup_payment", {
        "p_checkout_request_id": checkout,
        "p_receipt": receipt,
        "p_verified_amount": amount,
        "p_merchant_request_id": merchant,
    }).execute().data
    if not isinstance(finalized, dict) or finalized.get("success") is not True:
        raise RuntimeError("Atomic supplier setup payment finalization failed.")
    client.table("marketplace_supplier_setup_payments").update({
        "callback_payload": payload,
        "updated_at": now,
    }).eq("id", payment["id"]).execute()
    client.table("marketplace_supplier_mpesa_callback_inbox").update({
        "processed_at": now,
        "last_error": None,
    }).eq("checkout_request_id", checkout).execute()
    return {"acknowledged": True, "payment_status": "paid"}


@router.post("/supplier")
async def supplier_callback(request: Request):
    payload = await read_callback(request)
    try:
        await process_supplier_callback(payload)
        return {"ResultCode": 0, "ResultDesc": "Acknowledged"}
    except Exception as exc:
        print("Supplier callback requires reconciliation:", str(exc))
        raise HTTPException(status_code=503, detail="Supplier setup payment verification pending.")


async def process_marketplace_callback(payload: dict):
    callback = payload["Body"]["stkCallback"]
    checkout = clean(callback.get("CheckoutRequestID"))
    merchant = clean(callback.get("MerchantRequestID"))
    if not checkout or not merchant:
        raise ValueError("Marketplace callback references are incomplete.")

    client = db()
    rows = client.table("payments").select(
        "id,marketplace_order_id,checkout_id,user_id,amount,currency,payment_method,payment_status,"
        "transaction_reference,external_reference,mpesa_merchant_request_id,mpesa_phone"
    ).eq("external_reference", checkout).eq("payment_method", "mpesa").limit(1).execute().data or []

    if not rows:
        # Daraja can callback before the STK response has been linked to the
        # reserved payment attempt. Persist the callback for replay after link.
        client.table("marketplace_mpesa_callback_inbox").upsert({
            "checkout_request_id": checkout,
            "payload": payload,
            "received_at": datetime.now(timezone.utc).isoformat(),
            "last_error": "Waiting for STK checkout reference to be linked to payment",
        }, on_conflict="checkout_request_id").execute()
        return {"acknowledged": True, "queued": True}

    payment = rows[0]
    if not payment.get("checkout_id"):
        raise ValueError("Marketplace payment is not linked to a parent checkout.")
    if payment.get("mpesa_merchant_request_id") != merchant:
        raise ValueError("Marketplace merchant request ID mismatch.")

    # Never trust the callback's ResultCode alone. Confirm the final result
    # directly with Daraja before either failing or finalizing the payment.
    verified = await stk_query(marketplace_config(), checkout)
    if clean(verified.get("CheckoutRequestID")) != checkout or str(verified.get("ResponseCode")) != "0":
        raise ValueError("Safaricom STK Query has not confirmed this checkout.")
    if verified.get("MerchantRequestID") and clean(verified.get("MerchantRequestID")) != merchant:
        raise ValueError("Safaricom STK Query merchant request ID mismatch.")

    try:
        result_code = int(verified.get("ResultCode"))
    except (TypeError, ValueError):
        raise ValueError("Safaricom has not returned a final marketplace payment result.")

    now = datetime.now(timezone.utc).isoformat()
    if result_code == 4999:
        # Daraja 4999 is still processing, not a final decline. Keep the attempt
        # locked and persist the callback for reconciliation/replay.
        client.table("payments").update({
            "payment_status": "processing",
            "updated_at": now,
        }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
        client.table("marketplace_mpesa_callback_inbox").upsert({
            "checkout_request_id": checkout,
            "payload": payload,
            "received_at": now,
            "last_error": "Safaricom STK transaction is still processing.",
        }, on_conflict="checkout_request_id").execute()
        raise ValueError("Safaricom STK transaction is still processing; retain the active payment lock.")
    if result_code != 0:
        # A declined/cancelled STK must release the active-attempt lock so the
        # customer can safely retry. Never downgrade a payment already marked paid.
        client.table("payments").update({
            "payment_status": "failed",
            "updated_at": now,
        }).eq("id", payment["id"]).in_("payment_status", ["pending", "processing"]).execute()
        client.table("marketplace_mpesa_callback_inbox").update({
            "processed_at": now,
            "processing_attempts": 1,
            "last_error": None,
        }).eq("checkout_request_id", checkout).execute()
        return {"acknowledged": True, "payment_status": "failed"}

    items = callback.get("CallbackMetadata", {}).get("Item") if isinstance(callback.get("CallbackMetadata"), dict) else None
    try:
        amount = int(float(metadata(items, "Amount")))
    except (TypeError, ValueError):
        raise ValueError("Marketplace callback amount is invalid.")
    receipt = clean(metadata(items, "MpesaReceiptNumber")).upper()
    payer = normalize_phone(metadata(items, "PhoneNumber"))
    expected_phone = normalize_phone(payment.get("mpesa_phone"))
    if amount != int(float(payment["amount"])) or payment.get("currency") != "KES":
        raise ValueError("Marketplace callback amount or currency mismatch.")
    if not re.fullmatch(r"[A-Z0-9]{6,20}", receipt):
        raise ValueError("Marketplace M-Pesa receipt is invalid.")
    if not payer or (expected_phone and payer != expected_phone):
        raise ValueError("Marketplace callback payer does not match the payment phone.")

    result = client.rpc("mei_finalize_marketplace_checkout_mpesa_payment", {
        "p_payment_id": payment["id"],
        "p_checkout_request_id": checkout,
        "p_receipt": receipt,
        "p_verified_amount": amount,
        "p_verified_currency": "KES",
    }).execute().data
    if not isinstance(result, dict) or result.get("success") is not True:
        raise RuntimeError("Atomic marketplace payment finalization failed.")

    client.table("marketplace_mpesa_callback_inbox").update({
        "processed_at": now,
        "processing_attempts": 1,
        "last_error": None,
    }).eq("checkout_request_id", checkout).execute()
    return {"acknowledged": True, "payment_status": "paid"}


@router.post("/marketplace")
async def marketplace_callback(request: Request):
    payload = await read_callback(request)
    try:
        await process_marketplace_callback(payload)
        return {"ResultCode": 0, "ResultDesc": "Acknowledged"}
    except Exception as exc:
        print("Marketplace callback requires reconciliation:", str(exc))
        raise HTTPException(status_code=503, detail="Marketplace payment verification pending.")

@router.post("/reconcile")
async def reconcile_stale_payments(admin: dict = Depends(current_admin)):
    """Admin-triggered Daraja reconciliation across all setup and marketplace payments."""
    client = db()
    report = {"checked": 0, "failed": 0, "paid": 0, "still_processing": 0, "held_for_metadata": 0, "errors": []}
    now = datetime.now(timezone.utc).isoformat()

    async def reconcile_group(kind, table_name, select_fields, processor, inbox_table=None, checkout_field="checkout_request_id", merchant_field="merchant_request_id", extra_filter=None):
        query = client.table(table_name).select(select_fields).eq("payment_status", "processing")
        if extra_filter:
            query = query.eq(extra_filter[0], extra_filter[1])
        rows = query.limit(50).execute().data or []
        for payment in rows:
            checkout = clean(payment.get(checkout_field))
            merchant = clean(payment.get(merchant_field))
            if not checkout or (merchant_field and not merchant):
                continue
            if kind == "marketplace" and checkout.startswith("STK_INIT:"):
                continue
            report["checked"] += 1
            try:
                payload = None
                if inbox_table:
                    inbox = client.table(inbox_table).select("payload").eq(
                        "checkout_request_id", checkout
                    ).limit(1).execute().data or []
                    payload = inbox[0].get("payload") if inbox else None
                # Setup payment tables retain the original callback payload.
                stored = payment.get("callback_payload")
                if not isinstance(payload, dict) and isinstance(stored, dict):
                    payload = stored.get("safaricom_callback") if isinstance(stored.get("safaricom_callback"), dict) else stored
                # A synthetic envelope is sufficient for a Daraja status query and
                # a verified final decline. It cannot manufacture success metadata.
                if not isinstance(payload, dict) or not isinstance(payload.get("Body"), dict):
                    payload = {"Body": {"stkCallback": {
                        "CheckoutRequestID": checkout,
                        "MerchantRequestID": merchant,
                        "ResultCode": 4999,
                        "ResultDesc": "Admin reconciliation status check",
                    }}}
                await processor(payload)
                fresh = client.table(table_name).select("payment_status").eq("id", payment["id"]).limit(1).execute().data or []
                status = fresh[0].get("payment_status") if fresh else None
                if status == "paid":
                    report["paid"] += 1
                elif status == "failed":
                    report["failed"] += 1
                else:
                    report["still_processing"] += 1
            except Exception as exc:
                message = str(exc)[:300]
                lowered = message.lower()
                if "still processing" in lowered:
                    report["still_processing"] += 1
                elif any(term in lowered for term in ("callback amount", "amount is missing", "receipt", "payer")):
                    report["held_for_metadata"] += 1
                else:
                    report["errors"].append({"type": kind, "checkout": checkout, "error": message})
                if inbox_table:
                    try:
                        client.table(inbox_table).update({
                            "last_error": message,
                            "processing_attempts": 1,
                        }).eq("checkout_request_id", checkout).is_("processed_at", "null").execute()
                    except Exception as inbox_exc:
                        report["errors"].append({"type": kind + "_inbox", "checkout": checkout, "error": str(inbox_exc)[:200]})

    await reconcile_group(
        "marketplace", "payments",
        "id,external_reference,mpesa_merchant_request_id,payment_status",
        process_marketplace_callback,
        "marketplace_mpesa_callback_inbox",
        checkout_field="external_reference", merchant_field="mpesa_merchant_request_id",
        extra_filter=("payment_method", "mpesa"),
    )
    await reconcile_group(
        "shop_setup", "marketplace_shop_setup_payments",
        "id,checkout_request_id,merchant_request_id,payment_status,callback_payload",
        process_shop_callback, "marketplace_shop_mpesa_callback_inbox",
    )
    await reconcile_group(
        "supplier_setup", "marketplace_supplier_setup_payments",
        "id,checkout_request_id,merchant_request_id,payment_status,callback_payload",
        process_supplier_callback, "marketplace_supplier_mpesa_callback_inbox",
    )
    await reconcile_group(
        "provider_setup", "provider_setup_payments",
        "id,checkout_request_id,merchant_request_id,payment_status,callback_payload",
        process_provider_callback,
    )

    return {
        "success": True,
        "message": "Daraja reconciliation completed. Payments without original success metadata remain held and are never auto-approved.",
        "report": report,
        "completed_at": now,
    }

@router.get("/status")
async def callback_status():
    return {"success": True, "service": "MEI One M-Pesa callbacks", "status": "ready", "callbacks": {"shop": "/api/callbacks/shop", "provider": "/api/callbacks/provider", "supplier": "/api/callbacks/supplier", "marketplace": "/api/callbacks/marketplace"}, "shopCallbackRuntime": "FastAPI direct"}
