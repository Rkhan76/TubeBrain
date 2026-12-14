from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.crud import save_ingest
from app.db.models import User
from app.db.session import get_db
from app.ingestion.pipeline import process_video
from app.ingestion.youtube import (
    FetchFailed,
    InvalidYouTubeURL,
    fetch_metadata,
)


router = APIRouter(tags=["ingest"])


class IngestRequest(BaseModel):
    url: str


class VideoInfo(BaseModel):
    """Info about one video. `| None` means the field may be empty."""
    # Allow reading from the attributes of a DB object (Video), not only from a dict
    model_config = ConfigDict(from_attributes=True)

    id: int
    youtube_video_id: str | None
    source: str
    media_url: str | None
    thumbnail_url: str | None
    title: str | None
    duration_sec: int | None
    channel: str | None
    status: str


class IngestResponse(BaseModel):
    """What we send back to the client. The point of response_model: no
    extra/private field leaks by accident; only these fields go out."""
    kind: str            # "video" | "playlist"
    title: str | None
    playlist_id: int | None   # None for a single video
    videos: list[VideoInfo]


# This is `def`, not `async def`: yt-dlp is blocking, and FastAPI runs a normal `def`
# in a separate thread, so other requests don't get stuck.
@router.post("/ingest", response_model=IngestResponse)
def ingest(
    body: IngestRequest,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Takes the user's YouTube link, fetches the metadata, saves it to the DB, and
    starts extracting each video's transcript in the background."""
    try:
        data = fetch_metadata(body.url)
    except InvalidYouTubeURL as e:
        # 400 = client's mistake (bad link)
        raise HTTPException(status_code=400, detail=str(e))
    except FetchFailed as e:
        # 502 = the link was valid but fetching from YouTube failed
        raise HTTPException(status_code=502, detail=f"Could not fetch from YouTube: {e}")

    # We touch the DB only AFTER the data arrives from YouTube, so nothing is saved for a bad link
    playlist, videos = save_ingest(db, data, body.url, user.id)

    # These tasks run one after another AFTER the response is sent (a playlist's videos
    # run in a line, not all at once, which also avoids overloading YouTube).
    # process_video itself checks whether the video needs work (queued/failed). So a video that
    # another user already processed (status "ready") is NOT processed again: it is just linked to this user.
    for video in videos:
        if video.status in ("queued", "failed"):
            background_tasks.add_task(process_video, video.id)

    return {
        "kind": data["kind"],
        "title": data["title"],
        "playlist_id": playlist.id if playlist else None,
        "videos": videos,
    }
