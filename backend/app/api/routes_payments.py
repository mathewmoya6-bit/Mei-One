from typing import Literal

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field

from app.services.onboarding_payments import (
    authenticate_user,
    initiate_setup_payment,
    process_mpesa_callback,
)

router = APIRouter(prefix="/payments", tags=["payments"])


class SetupPaymentRequest(BaseModel):
    entity_id: str = Field(min_length=36, max_length=36)
    phone_number: str | None = Field(default=None, max_length=32)


@router.post("/onboarding/{kind}/stk")
async def start_onboarding_payment(
    kind: Literal["shop", "supplier", "professional"],
    body: SetupPaymentRequest,
    authorization: str | None = Header(default=None),
):
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "Sign in required")
    token = authorization.split(" ", 1)[1].strip()
    return await initiate_setup_payment(kind, body.entity_id, token, body.phone_number)


@router.post("/mpesa/callback/{kind}")
async def mpesa_callback(kind: Literal["shop", "supplier", "professional"], request: Request):
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(400, "Invalid callback JSON") from exc
    return await process_mpesa_callback(kind, payload)
