import hashlib
import logging
import os
import tempfile
from pathlib import Path

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.ingest import IngestResponse
from app.core.config import settings
from app.db.models import User, UserVideo, Video
from app.db.session import get_db
from app.ingestion import media
from app.ingestion.pipeline import process_video

logger = logging.getLogger(__name__)
router = APIRouter(tags=["upload"])

ALLOWED_EXTENSIONS = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"}
CHUNK = 1024 * 1024


# `def` (not async): saving and uploading big files is blocking work, FastAPI runs it in a thread
@router.post("/videos/upload", response_model=IngestResponse, status_code=201)
def upload_video(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    title: str | None = Form(None),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """The user's own video file: stored on Cloudinary, then transcribed (Whisper), chunked and embedded
    like a YouTube video. It is private: it is linked only to the uploader."""
    if not media.is_configured():
        raise HTTPException(503, "Video upload is not set up on the server yet")

    name = file.filename or "video"
    ext = Path(name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(400, "Please upload a video file (mp4, mov, webm, mkv, avi or m4v)")

    max_bytes = settings.max_upload_mb * 1024 * 1024
    digest = hashlib.sha256()
    size = 0
    fd, tmp_path = tempfile.mkstemp(suffix=ext)
    try:
        with os.fdopen(fd, "wb") as out:
            while chunk := file.file.read(CHUNK):
                size += len(chunk)
                if size > max_bytes:
                    raise HTTPException(413, f"This file is too large. The limit is {settings.max_upload_mb} MB")
                digest.update(chunk)
                out.write(chunk)
        if size == 0:
            raise HTTPException(400, "The file is empty")
        content_hash = digest.hexdigest()

        # The same file again (by this user or anyone): reuse it, nothing is uploaded or embedded twice
        video = db.scalar(select(Video).where(Video.content_hash == content_hash))
        if video is None:
            try:
                stored = media.upload_video(tmp_path, user.id)
            except Exception as e:   # the Cloudinary SDK raises plain exceptions
                logger.exception("Cloudinary upload failed")
                raise HTTPException(502, f"Could not store the video: {e}") from e

            display_title = (title or "").strip() or Path(name).stem
            video = Video(
                youtube_video_id=None,
                source="upload",
                title=display_title[:200],
                channel="My upload",
                duration_sec=stored["duration_sec"],
                media_url=stored["url"],
                cloudinary_public_id=stored["public_id"],
                thumbnail_url=stored["thumbnail_url"],
                content_hash=content_hash,
                status="queued",
            )
            db.add(video)
            try:
                db.flush()
            except Exception:
                # Two identical uploads at the same moment: the other one won, use that row
                db.rollback()
                video = db.scalar(select(Video).where(Video.content_hash == content_hash))
                if video is None:
                    raise
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass

    db.execute(
        pg_insert(UserVideo).values(user_id=user.id, video_id=video.id).on_conflict_do_nothing()
    )
    db.commit()
    db.refresh(video)

    if video.status in ("queued", "failed"):
        background_tasks.add_task(process_video, video.id)

    return {"kind": "video", "title": video.title, "playlist_id": None, "videos": [video]}
