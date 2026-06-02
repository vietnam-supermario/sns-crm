"""FastAPI application factory (scaled-down sales-crm app/server.py)."""

from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from app.api import activities, companies, contacts, stats, templates
from app.core.config import settings
from app.infra.database import init_db

STATIC_DIR = Path(__file__).parent / "static"


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Lightweight: create tables on startup instead of raw SQL migrations.
    await init_db()
    yield


app = FastAPI(title=settings.APP_NAME, lifespan=lifespan)

# CORS: allow the Chrome extension and localhost.
# Note (MV3): content.js fetches run in the PAGE context, so their Origin is
# https://chat.zalo.me (NOT chrome-extension://). The popup runs in the
# extension context (chrome-extension://). Allow all three.
# FastAPI's allow_origins can't prefix-match, so use allow_origin_regex.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"chrome-extension://.*|https://chat\.zalo\.me|https://(www\.)?linkedin\.com|http://localhost(:\d+)?|http://127\.0\.0\.1(:\d+)?",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(contacts.router)
app.include_router(companies.router)
app.include_router(templates.router)
app.include_router(activities.router)
app.include_router(stats.router)


@app.get("/health", tags=["Health"])
async def health():
    return {"status": "ok"}


@app.get("/view", include_in_schema=False)
async def view():
    """Serve the lightweight HTML viewer for manual verification."""
    return FileResponse(STATIC_DIR / "view.html")
