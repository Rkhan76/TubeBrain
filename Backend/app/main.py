import logging
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI
from sqlalchemy import text

from app.agent.tasks import recover_tasks
from app.api import auth, chat, ingest, playlists, search, tasks, upload, videos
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
    yield


app = FastAPI(title="TubeBrain", lifespan=lifespan)
app.include_router(auth.router)
app.include_router(ingest.router)
app.include_router(videos.router)
app.include_router(upload.router)
app.include_router(playlists.router)
app.include_router(search.router)
app.include_router(chat.router)
app.include_router(tasks.router)


@app.get("/health")
def health():
    return {"status": "ok"}
