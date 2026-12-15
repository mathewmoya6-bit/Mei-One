from typing import Any
import httpx
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from config import get_settings
from supabase import Client
from supabase import create_client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version
from supabase import create_client
from supabase import Client
from supabase import ClientOptions
from supabase import AuthApiError
from supabase import PostgrestAPIError
from supabase import SupabaseException
from supabase import __version__ as supabase_version

bearer = HTTPBearer(auto_error=False)

async def current_user(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)) -> dict[str, Any]:
    if not credentials or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required. Please sign in.")
    s = get_settings()
    if not s.supabase_url or not s.supabase_anon_key:
        raise HTTPException(status_code=503, detail="Supabase authentication is not configured.")
    headers = {"apikey": s.supabase_anon_key, "Authorization": f"Bearer {credentials.credentials}"}
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.get(f"{s.supabase_url.rstrip('/')}/auth/v1/user", headers=headers)
        if response.status_code != 200:
            raise HTTPException(status_code=401, detail="Your session is invalid or expired. Please sign in again.")
        user = response.json()
        if not isinstance(user, dict) or not user.get("id"):
            raise HTTPException(status_code=401, detail="Invalid user session.")
        user["_access_token"] = credentials.credentials
        return user
    except httpx.HTTPError:
        raise HTTPException(status_code=503, detail="Unable to verify your session right now.")

async def current_admin(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    from supabase import create_client
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Administrator verification is not configured.")
    try:
        admin_client = create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)
        rows = admin_client.table("admin_users").select("id,user_id,role,is_active,created_at").eq("user_id", user["id"]).limit(1).execute().data or []
        if not rows or rows[0].get("is_active") is not True:
            raise HTTPException(status_code=403, detail="Your MEI One administrator account is not active.")
        admin = rows[0]
        role = str(admin.get("role") or "").upper()
        allowed = {"SUPER_ADMIN", "ADMIN", "OPERATIONS", "FINANCE", "SUPPORT", "AUDITOR"}
        if role not in allowed:
            raise HTTPException(status_code=403, detail="Your administrator role does not have access.")
        admin["role"] = role
        return admin
    except HTTPException:
        raise
    except Exception as exc:
        print("Admin verification error:", str(exc))
        raise HTTPException(status_code=503, detail="Unable to verify administrator permissions.")

def admin_roles(*roles: str):
    async def dependency(admin: dict[str, Any] = Depends(current_admin)) -> dict[str, Any]:
        if roles and admin["role"] not in {r.upper() for r in roles}:
            raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        return admin
    return dependency
