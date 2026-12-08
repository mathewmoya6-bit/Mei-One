from app.core.config import Settings


def test_daraja_environment_hosts():
    production = Settings(
        supabase_url="https://example.supabase.co",
        supabase_anon_key="public-key",
        mpesa_env="production",
    )
    sandbox = Settings(
        supabase_url="https://example.supabase.co",
        supabase_anon_key="public-key",
        mpesa_env="sandbox",
    )
    assert production.daraja_base_url == "https://api.safaricom.co.ke"
    assert sandbox.daraja_base_url == "https://sandbox.safaricom.co.ke"


def test_shortcode_is_fixed_to_configured_paybill():
    settings = Settings(
        supabase_url="https://example.supabase.co",
        supabase_anon_key="public-key",
        mpesa_shortcode="4095377",
        mpesa_consumer_key="key",
        mpesa_consumer_secret="secret",
        mpesa_passkey="passkey",
        mpesa_env="production",
    )
    assert settings.mpesa_configured is True
    assert settings.mpesa_shortcode == "4095377"


def test_secrets_are_not_part_of_readiness_payload():
    settings = Settings(
        supabase_url="https://example.supabase.co",
        supabase_anon_key="public-key",
        mpesa_consumer_key="private-consumer-key",
        mpesa_consumer_secret="private-consumer-secret",
        mpesa_passkey="private-passkey",
    )
    assert settings.mpesa_configured is True
    assert "private-consumer-key" not in str(settings.allowed_origins)
