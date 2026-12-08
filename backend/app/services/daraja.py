import base64
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx

from app.core.config import get_settings


class DarajaError(RuntimeError):
    pass


def daraja_timestamp() -> str:
    return datetime.now(ZoneInfo("Africa/Nairobi")).strftime("%Y%m%d%H%M%S")


async def get_access_token() -> str:
    settings = get_settings()
    if not settings.mpesa_configured:
        raise DarajaError("M-Pesa production credentials are not configured")

    credentials = f"{settings.mpesa_consumer_key}:{settings.mpesa_consumer_secret}"
    basic = base64.b64encode(credentials.encode()).decode()
    url = settings.daraja_base_url + "/oauth/v1/generate?grant_type=client_credentials"

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.get(
                url,
                headers={"Authorization": f"Basic {basic}", "Accept": "application/json"},
            )
    except httpx.HTTPError as exc:
        raise DarajaError("Could not connect to Safaricom Daraja") from exc

    if response.status_code != 200:
        raise DarajaError(f"Safaricom OAuth failed with HTTP {response.status_code}")

    token = response.json().get("access_token")
    if not token:
        raise DarajaError("Safaricom did not return an access token")
    return token
