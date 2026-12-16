from functools import lru_cache
from urllib.parse import urlparse

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        extra="ignore",
        case_sensitive=False,
        validate_default=True,
    )

    port: int = Field(default=10000, ge=1, le=65535)
    node_env: str = "production"
    log_level: str = "INFO"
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

    @field_validator("node_env")
    @classmethod
    def normalize_environment(cls, value: str) -> str:
        value = value.strip().lower()
        if value not in {"production", "staging", "development", "test"}:
            raise ValueError("NODE_ENV must be production, staging, development, or test.")
        return value

    @field_validator("log_level")
    @classmethod
    def normalize_log_level(cls, value: str) -> str:
        value = value.strip().upper()
        if value not in {"CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"}:
            raise ValueError("LOG_LEVEL must be CRITICAL, ERROR, WARNING, INFO, or DEBUG.")
        return value

    @property
    def is_production(self) -> bool:
        return self.node_env == "production"

    @property
    def origins(self) -> list[str]:
        values = [x.strip().rstrip("/") for x in self.frontend_origins.split(",") if x.strip()]
        # Keep only unique, syntactically valid HTTP(S) origins; paths are not origins.
        unique: list[str] = []
        for value in values:
            parsed = urlparse(value)
            if parsed.scheme in {"https", "http"} and parsed.netloc and not parsed.path and not parsed.query and not parsed.fragment:
                if value not in unique:
                    unique.append(value)
        return unique


@lru_cache
def get_settings() -> Settings:
    return Settings()
