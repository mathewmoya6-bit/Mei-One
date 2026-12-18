import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.mpesa import normalize_phone, validate_config

def test_normalize_kenyan_phone():
    assert normalize_phone("0712345678") == "254712345678"
    assert normalize_phone("+254 712 345 678") == "254712345678"
    assert normalize_phone("0112345678") == "254112345678"
    assert normalize_phone("123") is None

def test_valid_production_config():
    validate_config({
        "consumer_key": "test-key",
        "consumer_secret": "test-secret",
        "passkey": "test-passkey",
        "shortcode": "4095377",
        "environment": "production",
        "callback_url": "https://mei-one-backend.onrender.com/api/callbacks/shop",
        "transaction_type": "CustomerPayBillOnline",
    })


def test_main_app_health_and_route_registration():
    from fastapi.testclient import TestClient
    from main import app
    client = TestClient(app)
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["runtime"] == "python-fastapi"
    paths = {route.path for route in app.routes}
    assert "/api/shops/setup-payment" in paths
    assert "/api/shops/mpesa-number" in paths
    assert "/api/callbacks/shop" in paths
    assert "/api/callbacks/provider" in paths
    assert "/api/callbacks/marketplace" in paths
    assert "/api/admin/stats" in paths
    assert "/api/marketplace/stk-push" in paths
    assert "/api/providers/setup-payment" in paths

def test_callback_payload_validation():
    from routes.callbacks import validate_callback
    payload = {"Body": {"stkCallback": {"CheckoutRequestID": "ws_CO_123456", "MerchantRequestID": "12345", "ResultCode": 0}}}
    assert validate_callback(payload) == "ws_CO_123456"
    import pytest
    with pytest.raises(ValueError):
        validate_callback({"Body": {"stkCallback": {"CheckoutRequestID": "x", "ResultCode": "bad"}}})


def test_shop_payment_failure_restores_valid_previous_status():
    from routes.callbacks import original_shop_status
    assert original_shop_status({"mei_previous_shop_status": "approved"}) == "approved"
    assert original_shop_status({"mei_previous_shop_status": "failed_payment"}) == "failed_payment"
    assert original_shop_status({"mei_previous_shop_status": "pending"}) == "pending"
    assert original_shop_status({"mei_previous_shop_status": "suspended"}) == "pending"
    assert original_shop_status(None) == "pending"


def test_direct_payment_routes_are_registered():
    from main import app
    paths = {route.path for route in app.routes}
    assert "/api/providers/setup-payment" in paths
    assert "/api/marketplace/stk-push" in paths
    assert "/api/marketplace/payment-status" in paths
    assert "/api/callbacks/provider" in paths
    assert "/api/callbacks/marketplace" in paths




def test_production_request_security_headers_and_request_id():
    from fastapi.testclient import TestClient
    from main import app
    client = TestClient(app)
    response = client.get("/", headers={"x-request-id": "mei-test-123"})
    assert response.status_code == 200
    assert response.headers["x-request-id"] == "mei-test-123"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.headers["cache-control"] == "no-cache"


def test_invalid_request_id_is_replaced():
    from fastapi.testclient import TestClient
    from main import app
    client = TestClient(app)
    response = client.get("/", headers={"x-request-id": "bad request id"})
    assert response.status_code == 200
    assert response.headers["x-request-id"] != "bad request id"
    assert len(response.headers["x-request-id"]) >= 20


def test_settings_parse_only_valid_frontend_origins():
    from config import Settings
    settings = Settings(
        node_env="production",
        frontend_origins="https://mei-one.com,https://www.mei-one.com,not-a-url,https://mei-one.com",
    )
    assert settings.origins == ["https://mei-one.com", "https://www.mei-one.com"]
    assert settings.is_production is True


def test_runtime_configuration_reports_missing_secrets_without_exposing_them():
    from main import validate_runtime_configuration
    errors = validate_runtime_configuration()
    assert isinstance(errors, list)
    assert all("service_role_key" not in item.lower() or "missing" in item.lower() for item in errors)


def test_marketplace_failed_stk_callback_releases_active_attempt(monkeypatch):
    import asyncio
    from types import SimpleNamespace
    import routes.callbacks as callbacks

    payment = {
        "id": "payment-1",
        "marketplace_order_id": "order-1",
        "user_id": "user-1",
        "amount": 500,
        "currency": "KES",
        "payment_method": "mpesa",
        "payment_status": "processing",
        "external_reference": "ws_CO_123456",
        "mpesa_merchant_request_id": "merchant-1",
        "mpesa_phone": "254712345678",
    }

    class FakeQuery:
        def __init__(self, client, table):
            self.client = client
            self.table = table
            self.update_values = None

        def select(self, *_args):
            return self

        def eq(self, *_args):
            return self

        def limit(self, *_args):
            return self

        def in_(self, *_args):
            return self

        def update(self, values):
            self.update_values = values
            return self

        def execute(self):
            if self.table == "payments" and self.update_values is None:
                return SimpleNamespace(data=[payment])
            if self.update_values is not None:
                self.client.updates.append((self.table, self.update_values))
            return SimpleNamespace(data=[{}])

    class FakeClient:
        def __init__(self):
            self.updates = []

        def table(self, name):
            return FakeQuery(self, name)

    fake_client = FakeClient()
    monkeypatch.setattr(callbacks, "db", lambda: fake_client)

    async def fake_stk_query(_config, checkout):
        assert checkout == "ws_CO_123456"
        return {
            "CheckoutRequestID": checkout,
            "MerchantRequestID": "merchant-1",
            "ResponseCode": "0",
            "ResultCode": "1032",
            "ResultDesc": "Request cancelled by customer",
        }

    monkeypatch.setattr(callbacks, "stk_query", fake_stk_query)
    payload = {
        "Body": {
            "stkCallback": {
                "CheckoutRequestID": "ws_CO_123456",
                "MerchantRequestID": "merchant-1",
                "ResultCode": 1032,
                "ResultDesc": "Request cancelled by customer",
            }
        }
    }

    result = asyncio.run(callbacks.process_marketplace_callback(payload))

    assert result["payment_status"] == "failed"
    assert ("payments", {"payment_status": "failed", "updated_at": fake_client.updates[0][1]["updated_at"]}) in fake_client.updates
    assert any(table == "marketplace_mpesa_callback_inbox" and values["processed_at"] for table, values in fake_client.updates)


def _shop_callback_test_harness(monkeypatch, *, payment_rows=None, verified_result=None, finalized=None):
    import routes.callbacks as callbacks
    from types import SimpleNamespace

    class FakeQuery:
        def __init__(self, client, table):
            self.client, self.table = client, table
            self.operation, self.values = "select", None

        def select(self, *_args): return self
        def eq(self, *_args): return self
        def limit(self, *_args): return self
        def in_(self, *_args): return self
        def is_(self, *_args): return self

        def update(self, values):
            self.operation, self.values = "update", values
            return self

        def upsert(self, values, **_kwargs):
            self.operation, self.values = "upsert", values
            return self

        def execute(self):
            if self.operation in {"update", "upsert"}:
                self.client.writes.append((self.table, self.operation, self.values))
                return SimpleNamespace(data=[self.values])
            if self.table == "marketplace_shop_setup_payments":
                return SimpleNamespace(data=self.client.payment_rows)
            if self.table == "marketplace_shops":
                return SimpleNamespace(data=[{"id": "shop-test", "shop_type": "basic", "category": "general merchandise"}])
            return SimpleNamespace(data=[])

    class FakeClient:
        def __init__(self):
            self.payment_rows = payment_rows or []
            self.writes = []
            self.rpc_calls = []

        def table(self, name): return FakeQuery(self, name)

        def rpc(self, name, args):
            self.rpc_calls.append((name, args))
            result = finalized if finalized is not None else {"success": True}

            class FakeRpcResult:
                def execute(self):
                    return SimpleNamespace(data=result)

            return FakeRpcResult()

    client = FakeClient()
    monkeypatch.setattr(callbacks, "db", lambda: client)

    async def fake_stk_query(_config, checkout):
        assert checkout == "ws_CO_SHOP_TEST123"
        return verified_result or {
            "CheckoutRequestID": checkout,
            "MerchantRequestID": "merchant-shop-test",
            "ResponseCode": "0",
            "ResultCode": "0",
            "ResultDesc": "The service request is processed successfully.",
        }

    monkeypatch.setattr(callbacks, "stk_query", fake_stk_query)
    payload = {
        "Body": {
            "stkCallback": {
                "CheckoutRequestID": "ws_CO_SHOP_TEST123",
                "MerchantRequestID": "merchant-shop-test",
                "ResultCode": 0,
                "CallbackMetadata": {
                    "Item": [
                        {"Name": "Amount", "Value": 1000},
                        {"Name": "MpesaReceiptNumber", "Value": "QWE123ABC"},
                        {"Name": "PhoneNumber", "Value": 254703738707},
                    ]
                },
            }
        }
    }
    return callbacks, client, payload


def _shop_payment_row():
    return {
        "id": "shop-payment-test",
        "shop_id": "shop-test",
        "owner_user_id": "owner-test",
        "amount": 1000,
        "currency": "KES",
        "phone_number": "254703738707",
        "payment_status": "processing",
        "checkout_request_id": "ws_CO_SHOP_TEST123",
        "merchant_request_id": "merchant-shop-test",
        "callback_payload": {"mei_previous_shop_status": "approved"},
    }


def test_shop_callback_4999_keeps_payment_processing_and_does_not_fail_shop(monkeypatch):
    import asyncio
    import pytest

    callbacks, client, payload = _shop_callback_test_harness(
        monkeypatch,
        payment_rows=[_shop_payment_row()],
        verified_result={
            "CheckoutRequestID": "ws_CO_SHOP_TEST123",
            "MerchantRequestID": "merchant-shop-test",
            "ResponseCode": "0",
            "ResultCode": "4999",
            "ResultDesc": "The transaction is still under processing",
        },
    )

    with pytest.raises(ValueError, match="still processing"):
        asyncio.run(callbacks.process_shop_callback(payload))

    assert not any(table in {"marketplace_shop_setup_payments", "marketplace_shops"}
                   for table, _operation, _values in client.writes)
    assert not any(table == "marketplace_shop_mpesa_callback_inbox"
                   and operation == "update"
                   for table, operation, _values in client.writes)


def test_shop_callback_cancelled_payment_restores_previous_shop_status(monkeypatch):
    import asyncio

    callbacks, client, payload = _shop_callback_test_harness(
        monkeypatch,
        payment_rows=[_shop_payment_row()],
        verified_result={
            "CheckoutRequestID": "ws_CO_SHOP_TEST123",
            "MerchantRequestID": "merchant-shop-test",
            "ResponseCode": "0",
            "ResultCode": "1032",
            "ResultDesc": "Request cancelled by customer",
        },
    )

    result = asyncio.run(callbacks.process_shop_callback(payload))

    assert result["acknowledged"] is True
    payment_update = next(values for table, operation, values in client.writes
                          if table == "marketplace_shop_setup_payments" and operation == "update")
    shop_update = next(values for table, operation, values in client.writes
                       if table == "marketplace_shops" and operation == "update")
    assert payment_update["payment_status"] == "failed"
    assert payment_update["result_code"] == "1032"
    assert shop_update["status"] == "approved"


def test_shop_callback_success_uses_atomic_finalizer_and_records_callback(monkeypatch):
    import asyncio

    callbacks, client, payload = _shop_callback_test_harness(
        monkeypatch, payment_rows=[_shop_payment_row()]
    )

    result = asyncio.run(callbacks.process_shop_callback(payload))

    assert result["acknowledged"] is True
    assert client.rpc_calls == [(
        "finalize_marketplace_shop_setup_payment",
        {
            "p_checkout_request_id": "ws_CO_SHOP_TEST123",
            "p_receipt": "QWE123ABC",
            "p_verified_amount": 1000,
            "p_merchant_request_id": "merchant-shop-test",
        },
    )]
    assert any(table == "marketplace_shop_setup_payments"
               and values.get("callback_payload", {}).get("safaricom_callback") == payload
               for table, _operation, values in client.writes)


def test_shop_callback_duplicate_success_is_handled_by_atomic_finalizer(monkeypatch):
    import asyncio

    callbacks, client, payload = _shop_callback_test_harness(
        monkeypatch, payment_rows=[_shop_payment_row()]
    )

    first = asyncio.run(callbacks.process_shop_callback(payload))
    second = asyncio.run(callbacks.process_shop_callback(payload))

    assert first["acknowledged"] is True
    assert second["acknowledged"] is True
    assert len(client.rpc_calls) == 2
    assert all(name == "finalize_marketplace_shop_setup_payment"
               for name, _args in client.rpc_calls)


def test_shop_callback_arriving_before_payment_link_is_queued(monkeypatch):
    import asyncio

    callbacks, client, payload = _shop_callback_test_harness(monkeypatch, payment_rows=[])

    result = asyncio.run(callbacks.process_shop_callback(payload))

    assert result == {"queued": True}
    assert ("marketplace_shop_mpesa_callback_inbox", "upsert", {
        "checkout_request_id": "ws_CO_SHOP_TEST123",
        "payload": payload,
        "received_at": client.writes[0][2]["received_at"],
        "last_error": "Waiting for STK request reference to be linked",
    }) in client.writes
    assert client.rpc_calls == []


def test_confirmed_stk_failure_only_releases_on_final_daraja_decline(monkeypatch):
    import asyncio
    import services.mpesa as mpesa

    async def fake_query(_cfg, checkout):
        assert checkout == "ws_CO_TEST123"
        return {
            "CheckoutRequestID": checkout,
            "ResponseCode": "0",
            "ResultCode": "1032",
            "ResultDesc": "Request cancelled by customer",
        }

    monkeypatch.setattr(mpesa, "stk_query", fake_query)
    result = asyncio.run(mpesa.confirmed_stk_failure({}, "ws_CO_TEST123"))
    assert result == {
        "result_code": "1032",
        "result_description": "Request cancelled by customer",
    }


def test_confirmed_stk_failure_keeps_4999_locked(monkeypatch):
    import asyncio
    import services.mpesa as mpesa

    async def fake_query(_cfg, checkout):
        return {
            "CheckoutRequestID": checkout,
            "ResponseCode": "0",
            "ResultCode": "4999",
            "ResultDesc": "Still processing",
        }

    monkeypatch.setattr(mpesa, "stk_query", fake_query)
    assert asyncio.run(mpesa.confirmed_stk_failure({}, "ws_CO_TEST123")) is None


def test_confirmed_stk_failure_keeps_success_for_callback_finalization(monkeypatch):
    import asyncio
    import services.mpesa as mpesa

    async def fake_query(_cfg, checkout):
        return {
            "CheckoutRequestID": checkout,
            "ResponseCode": "0",
            "ResultCode": "0",
            "ResultDesc": "Success",
        }

    monkeypatch.setattr(mpesa, "stk_query", fake_query)
    assert asyncio.run(mpesa.confirmed_stk_failure({}, "ws_CO_TEST123")) is None


def test_marketplace_callback_4999_keeps_attempt_processing(monkeypatch):
    import asyncio
    import pytest
    from types import SimpleNamespace
    import routes.callbacks as callbacks

    payment = {
        "id": "payment-4999",
        "marketplace_order_id": "order-4999",
        "user_id": "user-4999",
        "amount": 500,
        "currency": "KES",
        "payment_method": "mpesa",
        "payment_status": "processing",
        "external_reference": "ws_CO_4999TEST",
        "mpesa_merchant_request_id": "merchant-4999",
        "mpesa_phone": "254712345678",
    }

    class FakeQuery:
        def __init__(self, client, table):
            self.client, self.table = client, table
            self.operation, self.values = "select", None

        def select(self, *_args): return self
        def eq(self, *_args): return self
        def limit(self, *_args): return self
        def in_(self, *_args): return self

        def update(self, values):
            self.operation, self.values = "update", values
            return self

        def upsert(self, values, **_kwargs):
            self.operation, self.values = "upsert", values
            return self

        def execute(self):
            if self.operation == "select" and self.table == "payments":
                return SimpleNamespace(data=[payment])
            self.client.writes.append((self.table, self.operation, self.values))
            return SimpleNamespace(data=[self.values])

    class FakeClient:
        def __init__(self): self.writes = []
        def table(self, name): return FakeQuery(self, name)

    fake_client = FakeClient()
    monkeypatch.setattr(callbacks, "db", lambda: fake_client)

    async def fake_stk_query(_config, checkout):
        assert checkout == "ws_CO_4999TEST"
        return {
            "CheckoutRequestID": checkout,
            "MerchantRequestID": "merchant-4999",
            "ResponseCode": "0",
            "ResultCode": "4999",
            "ResultDesc": "The transaction is still under processing",
        }

    monkeypatch.setattr(callbacks, "stk_query", fake_stk_query)
    payload = {"Body": {"stkCallback": {
        "CheckoutRequestID": "ws_CO_4999TEST",
        "MerchantRequestID": "merchant-4999",
        "ResultCode": 4999,
    }}}

    with pytest.raises(ValueError, match="still processing"):
        asyncio.run(callbacks.process_marketplace_callback(payload))

    payment_update = next(values for table, operation, values in fake_client.writes
                          if table == "payments" and operation == "update")
    inbox_upsert = next(values for table, operation, values in fake_client.writes
                        if table == "marketplace_mpesa_callback_inbox" and operation == "upsert")
    assert payment_update["payment_status"] == "processing"
    assert inbox_upsert["checkout_request_id"] == "ws_CO_4999TEST"
    assert inbox_upsert["payload"] == payload
    assert inbox_upsert["last_error"] == "Safaricom STK transaction is still processing."
