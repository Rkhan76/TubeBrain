from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import Video, VideoTranscript
from app.db.session import get_db

router = APIRouter(tags=["videos"])

MAX_IDS = 200


class VideoListItem(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    youtube_video_id: str
    title: str | None
    channel: str | None
    duration_sec: int | None
    status: str
    segment_count: int | None
    chunk_count: int | None
    embedded_count: int | None


class VideoStatus(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    status: str                      # queued -> transcribing -> ... -> ready / failed
    error_message: str | None
    segment_count: int | None
    chunk_count: int | None
    embedded_count: int | None


class SegmentOut(BaseModel):
    start: float
    end: float
    text: str


class TranscriptOut(BaseModel):
    video_id: int
    source: str                      # "manual" | "auto"
    language: str
    segments: list[SegmentOut]


# For the library: all videos in the DB, newest first.
# TODO(auth): for now all videos are shown. Once auth is added, only the user's own videos.
@router.get("/videos", response_model=list[VideoListItem])
def list_videos(db: Session = Depends(get_db)):
    return db.scalars(select(Video).order_by(Video.id.desc())).all()


# The frontend asks for the status of all videos in a playlist in a single request:
#   GET /videos/status?ids=1&ids=2&ids=3
# (to avoid making a separate request per video)
@router.get("/videos/status", response_model=list[VideoStatus])
def videos_status(ids: list[int] = Query(...), db: Session = Depends(get_db)):
    if len(ids) > MAX_IDS:
        raise HTTPException(status_code=400, detail=f"Ek baar me max {MAX_IDS} ids")
    return db.scalars(select(Video).where(Video.id.in_(ids))).all()


# For viewing a transcript (mainly useful for checking things right now)
@router.get("/videos/{video_id}/transcript", response_model=TranscriptOut)
def video_transcript(video_id: int, db: Session = Depends(get_db)):
    row = db.get(VideoTranscript, video_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Is video ka transcript abhi nahi hai")
    return row
