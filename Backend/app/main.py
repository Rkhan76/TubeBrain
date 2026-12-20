import logging
import threading
import time
import traceback
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from sqlalchemy import text

from app.agent.tasks import recover_tasks
from app.api import admin, auth, chat, ingest, playlists, quizzes, search, tasks, upload, videos
from app.core import telemetry
from app.core.config import settings
from app.core.security import decode_access_token
from app.db import crud
from app.db.models import Base
from app.db.session import SessionLocal, engine
from app.ingestion.pipeline import process_video

logger = logging.getLogger(__name__)

# pgvector extension first (required for the vector type), then the tables.
# Create the tables if they don't exist (fine for learning now; Alembic migrations later)
with engine.begin() as conn:
    conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
Base.metadata.create_all(bind=engine)

# create_all does not add new columns to an existing table. Until Alembic is added, new columns
# are added here with "IF NOT EXISTS" (safe to run repeatedly).
with engine.begin() as conn:
    conn.execute(text(
        "ALTER TABLE videos "
        "ADD COLUMN IF NOT EXISTS segment_count INTEGER, "
        "ADD COLUMN IF NOT EXISTS chunk_count INTEGER, "
        "ADD COLUMN IF NOT EXISTS embedded_count INTEGER, "
        "ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'youtube', "
        "ADD COLUMN IF NOT EXISTS media_url TEXT, "
        "ADD COLUMN IF NOT EXISTS cloudinary_public_id VARCHAR, "
        "ADD COLUMN IF NOT EXISTS thumbnail_url TEXT, "
        "ADD COLUMN IF NOT EXISTS content_hash VARCHAR(64)"
    ))
    # Uploaded videos have no YouTube id
    conn.execute(text("ALTER TABLE videos ALTER COLUMN youtube_video_id DROP NOT NULL"))
    conn.execute(text(
        "CREATE UNIQUE INDEX IF NOT EXISTS ix_videos_content_hash ON videos (content_hash)"
    ))
    # Background tasks an answer started (tasks / video_summaries are new tables: create_all made them)
    conn.execute(text("ALTER TABLE messages ADD COLUMN IF NOT EXISTS task_ids JSONB"))
    # Roles: every existing user becomes a normal "user"
    conn.execute(text("ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'user'"))
    # The first admin of an existing database: ADMIN_EMAILS, but only while nobody is an admin yet
    if settings.admin_email_set and not conn.scalar(text("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1")):
        conn.execute(
            text("UPDATE users SET role = 'admin' WHERE email = ANY(:emails)"),
            {"emails": sorted(settings.admin_email_set)},
        )


def _recover_unfinished_videos() -> None:
    """Re-runs unfinished videos after a restart (in a separate thread, one after another).
    Background tasks die on restart, so a video used to stay stuck in an intermediate
    status in the DB. This covers that until a Redis worker is added."""
    with SessionLocal() as db:
        ids = crud.reset_stuck_videos(db)
    if ids:
        logger.info("Adhure videos dobara chala rahe hain: %s", ids)
    for video_id in ids:
        process_video(video_id)   # it claims the video itself, so no double processing


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Start recovery as soon as the server starts, but don't block startup (hence a thread)
    threading.Thread(target=_recover_unfinished_videos, daemon=True, name="recover").start()
    # Diagram/notes/summary tasks whose threads died with the old process go back in the queue
    threading.Thread(target=recover_tasks, daemon=True, name="recover-tasks").start()
    # Admin panel data: logs/usage are saved by one background writer; old rows are deleted once a day
    telemetry.install_log_handler()
    telemetry.start_writer()
    threading.Thread(target=telemetry.cleanup_loop, daemon=True, name="telemetry-cleanup").start()
    yield
    telemetry.flush()   # do not lose the last couple of seconds of logs on a normal shutdown


app = FastAPI(title="TubeBrain", lifespan=lifespan)


@app.middleware("http")
async def access_log(request: Request, call_next):
    """One row per API request (method, path, status, time, user) for the admin panel's Logs tab, and
    an error event with the traceback if a request crashes."""
    started = time.perf_counter()
    header = request.headers.get("authorization", "")
    user_id = decode_access_token(header[7:]) if header.lower().startswith("bearer ") else None
    try:
        response = await call_next(request)
    except Exception as e:
        telemetry.log_event(
            "error", "api", f"{request.method} {request.url.path} crashed: {type(e).__name__}: {e}",
            traceback.format_exc(), user_id,
        )
        telemetry.log_request(
            request.method, request.url.path, 500, int((time.perf_counter() - started) * 1000), user_id
        )
        raise
    telemetry.log_request(
        request.method, request.url.path, response.status_code, int((time.perf_counter() - started) * 1000), user_id
    )
    return response

app.include_router(auth.router)
app.include_router(ingest.router)
app.include_router(videos.router)
app.include_router(upload.router)
app.include_router(playlists.router)
app.include_router(search.router)
app.include_router(chat.router)
app.include_router(tasks.router)
app.include_router(quizzes.router)
app.include_router(admin.router)


@app.get("/health")
def health():
    return {"status": "ok"}
