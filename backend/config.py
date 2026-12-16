from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")
    port: int = 10000
    node_env: str = "production"
    frontend_origins: str = "https://mei-one.com,https://www.mei-one.com"
    supabase_url: str = ""
    supabase_anon_key: str = ""
    supabase_service_role_key: str = ""
    mpesa_consumer_key: str = ""
    mpesa_consumer_secret: str = ""
    mpesa_passkey: str = ""
    mpesa_shortcode: str = "4095377"
    mpesa_env: str = "production"
    mpesa_callback_url: str = ""
    mpesa_marketplace_callback_url: str = ""
    provider_setup_mpesa_consumer_key: str = ""
    provider_setup_mpesa_consumer_secret: str = ""
    provider_setup_mpesa_passkey: str = ""
    provider_setup_mpesa_shortcode: str = ""
    provider_setup_mpesa_environment: str = ""
    provider_setup_mpesa_transaction_type: str = "CustomerPayBillOnline"
    provider_setup_mpesa_callback_url: str = ""

    @property
    def origins(self) -> list[str]:
        return [x.strip() for x in self.frontend_origins.split(",") if x.strip()]

@lru_cache
def get_settings() -> Settings:
    return Settings()
