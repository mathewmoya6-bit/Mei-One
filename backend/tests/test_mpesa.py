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
