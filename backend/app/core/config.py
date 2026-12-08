from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    environment: str = "development"
    port: int = 8000
    supabase_url: str = ""
    supabase_anon_key: str = ""
    supabase_service_role_key: str = ""
    mpesa_env: str = "production"
    mpesa_consumer_key: str = ""
    mpesa_consumer_secret: str = ""
    mpesa_passkey: str = ""
    mpesa_shortcode: str = "4095377"
    mpesa_callback_base_url: str = ""
    allowed_origins_csv: str = "https://mei-one.com,https://www.mei-one.com"

    @property
    def allowed_origins(self) -> list[str]:
        return [origin.strip() for origin in self.allowed_origins_csv.split(",") if origin.strip()]

    @property
    def daraja_base_url(self) -> str:
        if self.mpesa_env.lower() == "production":
            return "https://api.safaricom.co.ke"
        if self.mpesa_env.lower() == "sandbox":
            return "https://sandbox.safaricom.co.ke"
        raise ValueError("MPESA_ENV must be production or sandbox")

    @property
    def mpesa_configured(self) -> bool:
        return all((
            self.mpesa_consumer_key,
            self.mpesa_consumer_secret,
            self.mpesa_passkey,
            self.mpesa_shortcode == "4095377",
            self.mpesa_env.lower() in {"production", "sandbox"},
        ))


@lru_cache
def get_settings() -> Settings:
    return Settings()
