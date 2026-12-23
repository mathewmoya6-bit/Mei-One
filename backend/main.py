import logging
import re
import time
import uuid
from contextlib import asynccontextmanager
from typing import AsyncIterator

import httpx
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from config import get_settings
from routes import admin, callbacks, growth, marketplace, mpesa, providers, shops, suppliers

settings = get_settings()
logger = logging.getLogger("mei_one.api")
REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,80}$")


def configure_logging() -> None:
    level = getattr(logging, str(settings.log_level).upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        force=True,
    )


def validate_runtime_configuration() -> list[str]:
    """Return safe, non-secret configuration errors for readiness checks."""
    errors: list[str] = []
    if not settings.supabase_url.startswith("https://"):
        errors.append("SUPABASE_URL must be an HTTPS URL.")
    if not settings.supabase_anon_key:
        errors.append("SUPABASE_ANON_KEY is missing.")
    if not settings.supabase_service_role_key:
        errors.append("SUPABASE_SERVICE_ROLE_KEY is missing.")
    if not settings.origins:
        errors.append("FRONTEND_ORIGINS must contain at least one origin.")
    if settings.is_production:
        if not settings.origins or any(not x.startswith("https://") for x in settings.origins):
            errors.append("Production frontend origins must use HTTPS.")
        if settings.mpesa_env.lower() != "production":
            errors.append("Production deployment must use MPESA_ENV=production.")
        for key, value in (("MPESA_CONSUMER_KEY", settings.mpesa_consumer_key), ("MPESA_CONSUMER_SECRET", settings.mpesa_consumer_secret), ("MPESA_PASSKEY", settings.mpesa_passkey)):
            if not value.strip():
                errors.append(f"{key} is missing.")
        if settings.mpesa_shortcode != "4095377":
            errors.append("Production PayBill must be 4095377.")
        if not settings.mpesa_callback_url.startswith("https://"):
            errors.append("MPESA_CALLBACK_URL must be an HTTPS callback URL.")
    return errors


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    configure_logging()
    errors = validate_runtime_configuration()
    if errors:
        logger.error("Runtime configuration is incomplete: %s", "; ".join(errors))
    else:
        logger.info("MEI One API configuration checks passed.")
    yield
    logger.info("MEI One API shutdown complete.")


app = FastAPI(
    title="MEI One Backend",
    description="Production API for MEI One customer, partner, marketplace and payment services.",
    version="2.1.0",
    lifespan=lifespan,
    docs_url="/docs",
    redoc_url="/redoc",
    openapi_url="/openapi.json",
    contact={"name": "MEI One Support", "url": "https://mei-one.com"},
)


@app.middleware("http")
async def request_context_and_security(request: Request, call_next):
    supplied_id = request.headers.get("x-request-id", "").strip()
    request_id = supplied_id if REQUEST_ID_PATTERN.fullmatch(supplied_id) else str(uuid.uuid4())
    request.state.request_id = request_id
    started = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        logger.exception(
            "Unhandled request exception request_id=%s method=%s path=%s",
            request_id,
            request.method,
            request.url.path,
        )
        response = JSONResponse(
            status_code=500,
            content={
                "success": False,
                "message": "An internal server error occurred.",
                "request_id": request_id,
            },
        )
    elapsed_ms = round((time.perf_counter() - started) * 1000, 2)
    response.headers["X-Request-ID"] = request_id
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Cache-Control"] = "no-store" if request.url.path.startswith("/api/") else "no-cache"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    if request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https":
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    logger.info(
        "request_complete request_id=%s method=%s path=%s status=%s duration_ms=%s",
        request_id,
        request.method,
        request.url.path,
        response.status_code,
        elapsed_ms,
    )
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=[
        "Authorization",
        "Content-Type",
        "apikey",
        "x-request-id",
        "x-client-info",
    ],
    expose_headers=["X-Request-ID"],
    max_age=600,
)


@app.get("/", tags=["System"])
async def root():
    return {
        "success": True,
        "application": "MEI One Backend",
        "status": "running",
        "runtime": "python-fastapi",
        "version": app.version,
    }


@app.get("/health", tags=["System"])
async def health():
    """Liveness probe: confirms that the process and event loop are responding."""
    return {
        "success": True,
        "status": "healthy",
        "runtime": "python-fastapi",
        "version": app.version,
    }


@app.get("/ready", tags=["System"])
async def readiness():
    """Readiness probe: validates required configuration and Supabase Auth reachability."""
    errors = validate_runtime_configuration()
    if errors:
        return JSONResponse(
            status_code=503,
            content={"success": False, "status": "not_ready", "checks": {"configuration": "failed"}, "errors": errors},
        )
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=3.0)) as client:
            response = await client.get(
                settings.supabase_url.rstrip("/") + "/auth/v1/health",
                headers={"apikey": settings.supabase_anon_key},
            )
        if response.status_code >= 500:
            raise RuntimeError("Supabase Auth health endpoint returned a server error.")
    except Exception:
        logger.exception("Readiness check failed: Supabase Auth is unreachable.")
        return JSONResponse(
            status_code=503,
            content={
                "success": False,
                "status": "not_ready",
                "checks": {"configuration": "passed", "supabase_auth": "failed"},
            },
        )
    return {
        "success": True,
        "status": "ready",
        "checks": {"configuration": "passed", "supabase_auth": "reachable"},
    }


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    request_id = getattr(request.state, "request_id", "unavailable")
    logger.exception("Unhandled MEI One API error request_id=%s path=%s", request_id, request.url.path)
    return JSONResponse(
        status_code=500,
        content={
            "success": False,
            "message": "An internal server error occurred.",
            "request_id": request_id,
        },
        headers={"X-Request-ID": request_id},
    )


app.include_router(mpesa.router, prefix="/api/mpesa", tags=["M-Pesa"])
app.include_router(callbacks.router, prefix="/api/callbacks", tags=["Callbacks"])
app.include_router(shops.router, prefix="/api/shops", tags=["Shops"])
app.include_router(providers.router, prefix="/api/providers", tags=["Providers"])
app.include_router(suppliers.router, prefix="/api/suppliers", tags=["Suppliers"])
app.include_router(marketplace.router, prefix="/api/marketplace", tags=["Marketplace"])
app.include_router(admin.router, prefix="/api/admin", tags=["Admin"])\napp.include_router(growth.router, prefix="/api/admin/growth", tags=["Growth & Lead Discovery"])
