from fastapi import APIRouter, Depends, HTTPException, Query
from auth import current_admin, current_user
from config import get_settings
from supabase import create_client

router = APIRouter()
ALLOWED_ROLES = {"SUPER_ADMIN", "ADMIN", "OPERATIONS", "FINANCE", "SUPPORT", "AUDITOR"}
DATA_SECTIONS = {"users": ("profiles", "Users"), "services": ("services", "Services"), "payments": ("payments", "Payments"), "activity": ("activity_logs", "Activity")}

def db():
    s = get_settings()
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)

@router.get("/status")
async def status(admin: dict = Depends(current_admin)):
    return {"success": True, "service": "MEI One Administration API", "status": "ready", "administrator": {"user_id": admin["user_id"], "role": admin["role"], "active": admin["is_active"]}}

@router.get("/me")
async def me(admin: dict = Depends(current_admin), user: dict = Depends(current_user)):
    return {"success": True, "administrator": admin, "user": {"id": user["id"], "email": user.get("email")}}

@router.get("/stats")
async def stats(admin: dict = Depends(current_admin)):
    client = db()
    result = {}
    partial = False
    for key, table in (("users", "profiles"), ("services", "services"), ("payments", "payments"), ("activity", "activity_logs")):
        try:
            response = client.table(table).select("*", count="exact", head=True).execute()
            result[key] = response.count if response.count is not None else 0
        except Exception as exc:
            print(f"Admin count failed for {table}:", str(exc))
            result[key] = None
            partial = True
    return {"success": True, "stats": result, "partial": partial}

@router.get("/activity")
async def activity(limit: int = Query(default=10, ge=1, le=100), admin: dict = Depends(current_admin)):
    try:
        rows = db().table("activity_logs").select("id,action,entity_type,description,created_at").order("created_at", desc=True).limit(limit).execute().data or []
        return {"success": True, "count": len(rows), "activity": rows}
    except Exception as exc:
        print("Admin activity query failed:", str(exc))
        raise HTTPException(status_code=503, detail="Unable to load recent activity.")

@router.get("/data/{section}")
async def data(section: str, limit: int = Query(default=100, ge=1, le=100), offset: int = Query(default=0, ge=0), admin: dict = Depends(current_admin)):
    section = section.lower()
    config = DATA_SECTIONS.get(section)
    if not config:
        raise HTTPException(status_code=400, detail="Unsupported administrator data section.")
    table, title = config
    try:
        result = db().table(table).select("*", count="exact").order("created_at", desc=True).range(offset, offset + limit - 1).execute()
        records = result.data or []
        return {"success": True, "section": section, "title": title, "count": result.count if result.count is not None else len(records), "limit": limit, "offset": offset, "records": records}
    except Exception as exc:
        print("Admin data query failed:", section, str(exc))
        raise HTTPException(status_code=503, detail=f"Unable to load {title.lower()}.")
