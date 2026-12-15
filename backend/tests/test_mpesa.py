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
