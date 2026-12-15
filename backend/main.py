import logging
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from config import get_settings
from routes import admin, callbacks, marketplace, mpesa, providers, shops

settings = get_settings()
logging.basicConfig(level=logging.INFO)
app = FastAPI(title="MEI One Backend", version="2.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "apikey", "x-request-id"],
)

@app.get("/")
async def root():
    return {"success": True, "application": "MEI One Backend", "status": "running", "runtime": "python-fastapi"}

@app.get("/health")
async def health():
    return {"success": True, "status": "healthy", "runtime": "python-fastapi"}

@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    logging.exception("Unhandled MEI One API error")
    return JSONResponse(status_code=500, content={"success": False, "message": "An internal server error occurred"})

app.include_router(mpesa.router, prefix="/api/mpesa", tags=["M-Pesa"])
app.include_router(callbacks.router, prefix="/api/callbacks", tags=["Callbacks"])
app.include_router(shops.router, prefix="/api/shops", tags=["Shops"])
app.include_router(providers.router, prefix="/api/providers", tags=["Providers"])
app.include_router(marketplace.router, prefix="/api/marketplace", tags=["Marketplace"])
app.include_router(admin.router, prefix="/api/admin", tags=["Admin"])
