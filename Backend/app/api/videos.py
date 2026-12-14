from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.crud import purge_upload_if_orphan, remove_video_for_user, user_video_ids
from app.db.models import User, Video, VideoTranscript
from app.db.session import get_db

router = APIRouter(tags=["videos"])

MAX_IDS = 200


class VideoListItem(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    youtube_video_id: str | None
    source: str
    media_url: str | None
    thumbnail_url: str | None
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


# For the library: the videos THIS user has added, newest first.
@router.get("/videos", response_model=list[VideoListItem])
def list_videos(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return db.scalars(
        select(Video).where(Video.id.in_(user_video_ids(user.id))).order_by(Video.id.desc())
    ).all()


# The frontend asks for the status of all videos in a playlist in a single request:
#   GET /videos/status?ids=1&ids=2&ids=3
# (to avoid making a separate request per video)
@router.get("/videos/status", response_model=list[VideoStatus])
def videos_status(
    ids: list[int] = Query(...),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    if len(ids) > MAX_IDS:
        raise HTTPException(status_code=400, detail=f"At most {MAX_IDS} ids per request")
    # Ids that are not this user's are silently left out
    return db.scalars(
        select(Video).where(Video.id.in_(ids), Video.id.in_(user_video_ids(user.id)))
    ).all()


# For viewing a transcript (mainly useful for checking things right now)
@router.get("/videos/{video_id}/transcript", response_model=TranscriptOut)
def video_transcript(
    video_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    mine = db.scalar(
        select(Video.id).where(Video.id == video_id, Video.id.in_(user_video_ids(user.id)))
    )
    row = db.get(VideoTranscript, video_id) if mine else None
    if row is None:
        raise HTTPException(status_code=404, detail="This video has no transcript yet")
    return row


# The user's "delete": the video just stops being visible to THIS user (it is not really deleted,
# other users keep it). If they add the same link again later, it is instantly there (no reprocessing).
@router.delete("/videos/{video_id}", status_code=204)
def delete_video(
    video_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    if not remove_video_for_user(db, user.id, video_id):
        raise HTTPException(status_code=404, detail="This video is not in your library")
    purge_upload_if_orphan(db, video_id)
