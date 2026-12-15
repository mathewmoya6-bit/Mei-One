from functools import lru_cache
from supabase import Client, create_client
from config import get_settings

@lru_cache
def get_admin_client() -> Client:
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise RuntimeError("Supabase service configuration is incomplete")
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

def get_supabase_url() -> str:
    value = get_settings().supabase_url.strip().rstrip("/")
    if not value.startswith("https://"):
        raise RuntimeError("SUPABASE_URL must be a valid HTTPS URL")
    return value
