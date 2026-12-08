from fastapi import APIRouter

from app.core.config import get_settings

router = APIRouter()


@router.get("/readiness")
async def readiness():
    settings = get_settings()
    return {
        "status": "ready",
        "supabase_configured": bool(settings.supabase_url and settings.supabase_anon_key),
        "supabase_admin_configured": bool(settings.supabase_service_role_key),
        "mpesa_configured": settings.mpesa_configured,
        "mpesa_environment": settings.mpesa_env.lower(),
        "mpesa_shortcode": settings.mpesa_shortcode,
    }
