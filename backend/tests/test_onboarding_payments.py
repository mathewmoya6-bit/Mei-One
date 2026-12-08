from app.services.onboarding_payments import normalize_ke_phone


def test_normalize_kenyan_phone_formats():
    assert normalize_ke_phone("0720 216 985") == "254720216985"
    assert normalize_ke_phone("+254720216985") == "254720216985"
    assert normalize_ke_phone("720216985") == "254720216985"


def test_reject_invalid_phone_numbers():
    assert normalize_ke_phone("12345") is None
    assert normalize_ke_phone("+1 202 555 0100") is None
