from fastapi import APIRouter, Depends, Header, HTTPException
import httpx

from app.core.config import get_settings

router = APIRouter()


async def current_user(authorization: str | None = Header(default=None)) -> dict:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Sign in required")

    token = authorization.split(" ", 1)[1].strip()
    if not token:
        raise HTTPException(status_code=401, detail="Invalid session")

    settings = get_settings()
    url = settings.supabase_url.rstrip("/") + "/auth/v1/user"
    headers = {
        "apikey": settings.supabase_anon_key,
        "Authorization": f"Bearer {token}",
    }

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(url, headers=headers)
    except httpx.HTTPError:
        raise HTTPException(status_code=503, detail="Authentication service temporarily unavailable")

    if response.status_code != 200:
        raise HTTPException(status_code=401, detail="Invalid or expired session")

    user = response.json()
    if not user.get("id"):
        raise HTTPException(status_code=401, detail="Invalid session")
    return user


@router.get("/me")
async def me(user: dict = Depends(current_user)):
    return {
        "id": user["id"],
        "email": user.get("email"),
        "phone": user.get("phone"),
        "role": user.get("role"),
    }
