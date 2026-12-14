from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import Playlist, PlaylistVideo, User
from app.db.session import get_db

router = APIRouter(tags=["playlists"])


class PlaylistOut(BaseModel):
    id: int
    title: str | None
    video_ids: list[int]   # in playlist order


# Only this user's playlists
@router.get("/playlists", response_model=list[PlaylistOut])
def list_playlists(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    # LEFT JOIN: so empty playlists are included. Order: newest playlist first, then videos by position
    rows = db.execute(
        select(Playlist.id, Playlist.title, PlaylistVideo.video_id)
        .join(PlaylistVideo, PlaylistVideo.playlist_id == Playlist.id, isouter=True)
        .where(Playlist.user_id == user.id)
        .order_by(Playlist.id.desc(), PlaylistVideo.position)
    ).all()

    playlists: dict[int, PlaylistOut] = {}   # a dict remembers insertion order
    for playlist_id, title, video_id in rows:
        item = playlists.setdefault(
            playlist_id, PlaylistOut(id=playlist_id, title=title, video_ids=[])
        )
        if video_id is not None:
            item.video_ids.append(video_id)
    return list(playlists.values())
