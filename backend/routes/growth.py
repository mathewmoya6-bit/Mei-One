import uuid
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from supabase import create_client

from auth import admin_roles, current_admin
from config import get_settings

router = APIRouter()
WRITE_ROLES = ("SUPER_ADMIN", "ADMIN", "OPERATIONS")


def db():
    s = get_settings()
    if not s.supabase_url or not s.supabase_service_role_key:
        raise HTTPException(status_code=503, detail="Growth database is not configured.")
    return create_client(s.supabase_url.rstrip("/"), s.supabase_service_role_key)


class LeadInput(BaseModel):
    lead_type: Literal["provider", "shop", "buyer"]
    source_kind: Literal["manual", "public_web", "partner_referral", "inbound_signup", "ad_campaign", "marketplace_enquiry"] = "manual"
    source_provider: str = Field(default="manual", max_length=120)
    business_name: str | None = Field(default=None, max_length=240)
    contact_name: str | None = Field(default=None, max_length=180)
    email: str | None = Field(default=None, max_length=254)
    phone: str | None = Field(default=None, max_length=40)
    website_url: str | None = Field(default=None, max_length=500)
    source_url: str | None = Field(default=None, max_length=1000)
    category: str | None = Field(default=None, max_length=160)
    county: str | None = Field(default=None, max_length=120)
    town: str | None = Field(default=None, max_length=120)
    country_code: str = Field(default="KE", min_length=2, max_length=2)
    description: str | None = Field(default=None, max_length=2000)
    notes: str | None = Field(default=None, max_length=2000)
    consent_status: Literal["unknown", "public_business_contact", "explicit_opt_in", "not_required", "do_not_contact"] = "unknown"


class LeadPatch(BaseModel):
    lead_status: Literal["new", "reviewed", "qualified", "contacted", "converted", "dismissed"] | None = None
    consent_status: Literal["unknown", "public_business_contact", "explicit_opt_in", "not_required", "do_not_contact"] | None = None
    notes: str | None = Field(default=None, max_length=2000)
    next_follow_up_at: datetime | None = None
    lead_score: int | None = Field(default=None, ge=0, le=100)


class EventInput(BaseModel):
    event_type: Literal["email_sent", "email_received", "delivery_failed", "follow_up_scheduled", "reply_classified", "opt_out", "note"]
    channel: Literal["email", "phone", "sms", "web", "other"] = "email"
    recipient_email: str | None = Field(default=None, max_length=254)
    subject: str | None = Field(default=None, max_length=300)
    gmail_message_id: str | None = Field(default=None, max_length=200)
    gmail_thread_id: str | None = Field(default=None, max_length=200)
    classification: Literal["interested", "not_interested", "needs_information", "quotation_request", "partnership", "out_of_office", "complaint", "unsubscribe", "other"] | None = None
    body_excerpt: str | None = Field(default=None, max_length=1000)
    occurred_at: datetime | None = None
    metadata: dict = Field(default_factory=dict)


def normalize_lead(body: LeadInput, admin: dict) -> dict:
    data = body.model_dump(exclude_none=True)
    if not (data.get("business_name") or data.get("email") or data.get("phone")):
        raise HTTPException(status_code=422, detail="Add a business name or a contact identifier.")
    if body.lead_type == "buyer" and body.consent_status not in ("explicit_opt_in", "not_required"):
        raise HTTPException(status_code=422, detail="Buyer leads must be an opt-in enquiry or a non-personal organisational enquiry.")
    if body.lead_type != "buyer" and body.source_kind == "public_web" and body.consent_status == "unknown":
        data["consent_status"] = "public_business_contact"
    raw = data.get("website_url") or data.get("email") or data.get("phone") or data.get("business_name")
    data["dedupe_key"] = str(raw).strip().lower().removeprefix("https://").removeprefix("http://").rstrip("/") if raw else None
    data["country_code"] = body.country_code.upper()
    data["created_by"] = admin["user_id"]
    return data


@router.get("/overview")
async def overview(limit: int = Query(default=500, ge=1, le=500), admin: dict = Depends(current_admin)):
    client = db()
    try:
        leads = client.table("growth_prospect_leads").select("*").order("created_at", desc=True).limit(limit).execute().data or []
        runs = client.table("growth_lead_discovery_runs").select("*").order("created_at", desc=True).limit(30).execute().data or []
        events = client.table("growth_outreach_events").select("*").order("occurred_at", desc=True).limit(100).execute().data or []
        now = datetime.now(timezone.utc).isoformat()
        counts = {"all": len(leads), "provider": sum(x.get("lead_type") == "provider" for x in leads), "shop": sum(x.get("lead_type") == "shop" for x in leads), "buyer": sum(x.get("lead_type") == "buyer" for x in leads), "new": sum(x.get("lead_status") == "new" for x in leads), "follow_up_due": sum(bool(x.get("next_follow_up_at")) and x["next_follow_up_at"] <= now and x.get("lead_status") not in ("converted", "dismissed") for x in leads)}
        return {"success": True, "counts": counts, "leads": leads, "runs": runs, "events": events}
    except Exception as exc:
        print("Growth overview failed:", str(exc))
        raise HTTPException(status_code=503, detail="Unable to load Growth & Lead Discovery records.")


@router.post("/leads")
async def create_lead(body: LeadInput, admin: dict = Depends(admin_roles(*WRITE_ROLES))):
    client = db()
    data = normalize_lead(body, admin)
    try:
        if data.get("dedupe_key"):
            existing = client.table("growth_prospect_leads").select("id").eq("lead_type", data["lead_type"]).eq("dedupe_key", data["dedupe_key"]).limit(1).execute().data or []
            if existing:
                raise HTTPException(status_code=409, detail="This prospect already exists.")
        result = client.table("growth_prospect_leads").insert(data).execute()
        return {"success": True, "lead": (result.data or [None])[0]}
    except HTTPException:
        raise
    except Exception as exc:
        print("Growth lead insert failed:", str(exc))
        raise HTTPException(status_code=503, detail="Unable to save this prospect.")


@router.post("/leads/import")
async def import_leads(rows: list[LeadInput], admin: dict = Depends(admin_roles(*WRITE_ROLES))):
    if not rows or len(rows) > 250:
        raise HTTPException(status_code=422, detail="Import between 1 and 250 valid rows.")
    client = db()
    inserted = duplicates = rejected = 0
    for body in rows:
        try:
            data = normalize_lead(body, admin)
            if data.get("dedupe_key"):
                found = client.table("growth_prospect_leads").select("id").eq("lead_type", data["lead_type"]).eq("dedupe_key", data["dedupe_key"]).limit(1).execute().data or []
                if found:
                    duplicates += 1
                    continue
            client.table("growth_prospect_leads").insert(data).execute()
            inserted += 1
        except Exception:
            rejected += 1
    return {"success": True, "inserted": inserted, "duplicates": duplicates, "rejected": rejected}


@router.patch("/leads/{lead_id}")
async def update_lead(lead_id: uuid.UUID, body: LeadPatch, admin: dict = Depends(admin_roles(*WRITE_ROLES))):
    updates = body.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=422, detail="No changes supplied.")
    if updates.get("consent_status") == "do_not_contact":
        updates["lead_status"] = "dismissed"
        updates["next_follow_up_at"] = None
    if updates.get("lead_status") in ("reviewed", "qualified", "contacted", "converted"):
        updates["reviewed_by"] = admin["user_id"]
        updates["reviewed_at"] = datetime.now(timezone.utc).isoformat()
    updates["updated_at"] = datetime.now(timezone.utc).isoformat()
    try:
        result = db().table("growth_prospect_leads").update(updates).eq("id", str(lead_id)).execute()
        if not result.data:
            raise HTTPException(status_code=404, detail="Prospect not found.")
        return {"success": True, "lead": result.data[0]}
    except HTTPException:
        raise
    except Exception as exc:
        print("Growth lead update failed:", str(exc))
        raise HTTPException(status_code=503, detail="Unable to update this prospect.")


@router.post("/leads/{lead_id}/events")
async def create_event(lead_id: uuid.UUID, body: EventInput, admin: dict = Depends(admin_roles(*WRITE_ROLES))):
    client = db()
    try:
        lead = client.table("growth_prospect_leads").select("id,consent_status,email").eq("id", str(lead_id)).limit(1).execute().data or []
        if not lead:
            raise HTTPException(status_code=404, detail="Prospect not found.")
        if body.event_type == "email_sent":
            consent = lead[0].get("consent_status")
            if consent == "do_not_contact" or consent not in ("public_business_contact", "explicit_opt_in", "not_required"):
                raise HTTPException(status_code=409, detail="This prospect is not eligible for outreach. Check contact permission first.")
            saved_email = (lead[0].get("email") or "").strip().lower()
            if body.recipient_email and saved_email and body.recipient_email.strip().lower() != saved_email:
                raise HTTPException(status_code=409, detail="The outreach recipient must match the prospect's recorded business email.")
        record = body.model_dump(exclude_none=True)
        record.update({"lead_id": str(lead_id), "created_by": admin["user_id"]})
        if body.event_type == "delivery_failed":
            record["event_type"] = "delivery_failed"
            record["classification"] = "other"
            client.table("growth_prospect_leads").update({"consent_status": "do_not_contact", "lead_status": "dismissed", "next_follow_up_at": None}).eq("id", str(lead_id)).execute()
        elif body.event_type == "opt_out" or body.classification == "unsubscribe":
            record["event_type"] = "opt_out"
            client.table("growth_prospect_leads").update({"consent_status": "do_not_contact", "lead_status": "dismissed", "next_follow_up_at": None}).eq("id", str(lead_id)).execute()
        elif body.classification in ("not_interested", "complaint"):
            client.table("growth_prospect_leads").update({"lead_status": "dismissed", "next_follow_up_at": None}).eq("id", str(lead_id)).execute()
        elif body.classification in ("interested", "quotation_request", "partnership"):
            client.table("growth_prospect_leads").update({"lead_status": "qualified", "reviewed_by": admin["user_id"], "reviewed_at": datetime.now(timezone.utc).isoformat()}).eq("id", str(lead_id)).execute()
        if body.event_type == "email_sent":
            client.table("growth_prospect_leads").update({"lead_status": "contacted"}).eq("id", str(lead_id)).neq("consent_status", "do_not_contact").execute()
        if body.event_type == "follow_up_scheduled" and body.occurred_at:
            client.table("growth_prospect_leads").update({"next_follow_up_at": body.occurred_at.isoformat()}).eq("id", str(lead_id)).execute()
        result = client.table("growth_outreach_events").insert(record).execute()
        return {"success": True, "event": (result.data or [None])[0]}
    except HTTPException:
        raise
    except Exception as exc:
        print("Growth event insert failed:", str(exc))
        raise HTTPException(status_code=503, detail="Unable to record outreach event.")
