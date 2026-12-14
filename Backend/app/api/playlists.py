from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user

from app.db.models import Playlist, PlaylistVideo, User, UserVideo
from app.db.session import get_db

router = APIRouter(tags=["playlists"])


class PlaylistOut(BaseModel):
    id: int
    title: str | None
    video_ids: list[int]   # in playlist order


class PlaylistCreate(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    video_ids: list[int] = Field(min_length=1, max_length=500)


class PlaylistRename(BaseModel):
    title: str = Field(min_length=1, max_length=100)


class VideoIds(BaseModel):
    video_ids: list[int] = Field(min_length=1, max_length=500)


def _playlist_out(db: Session, playlist: Playlist) -> PlaylistOut:
    ids = db.scalars(
        select(PlaylistVideo.video_id)
        .where(PlaylistVideo.playlist_id == playlist.id)
        .order_by(PlaylistVideo.position)
    ).all()
    return PlaylistOut(id=playlist.id, title=playlist.title, video_ids=list(ids))


def _own_playlist(db: Session, user: User, playlist_id: int) -> Playlist:
    """The playlist, only if it belongs to this user (else 404, so ids of others don't leak)."""
    playlist = db.scalar(
        select(Playlist).where(Playlist.id == playlist_id, Playlist.user_id == user.id)
    )
    if playlist is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Playlist not found")
    return playlist


def _own_video_ids(db: Session, user: User, video_ids: list[int]) -> list[int]:
    """Drops duplicates (keeping order) and checks every video is in the user's library."""
    unique = list(dict.fromkeys(video_ids))
    owned = set(
        db.scalars(
            select(UserVideo.video_id).where(
                UserVideo.user_id == user.id, UserVideo.video_id.in_(unique)
            )
        )
    )
    if len(owned) != len(unique):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Some videos are not in your library")
    return unique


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


# A playlist the user builds by hand (source_url stays empty: it did not come from YouTube)
@router.post("/playlists", response_model=PlaylistOut, status_code=status.HTTP_201_CREATED)
def create_playlist(
    body: PlaylistCreate, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    title = body.title.strip()
    if not title:
        raise HTTPException(422, "Please enter a name")
    video_ids = _own_video_ids(db, user, body.video_ids)
    playlist = Playlist(user_id=user.id, title=title, source_url=None)
    db.add(playlist)
    db.flush()   # get playlist.id
    for position, video_id in enumerate(video_ids):
        db.add(PlaylistVideo(playlist_id=playlist.id, video_id=video_id, position=position))
    db.commit()
    return _playlist_out(db, playlist)


@router.patch("/playlists/{playlist_id}", response_model=PlaylistOut)
def rename_playlist(
    playlist_id: int,
    body: PlaylistRename,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    playlist = _own_playlist(db, user, playlist_id)
    title = body.title.strip()
    if not title:
        raise HTTPException(422, "Please enter a name")
    playlist.title = title
    db.commit()
    return _playlist_out(db, playlist)


# Deletes only the group. The videos stay in the user's library.
@router.delete("/playlists/{playlist_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_playlist(
    playlist_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    playlist = _own_playlist(db, user, playlist_id)
    db.execute(delete(PlaylistVideo).where(PlaylistVideo.playlist_id == playlist.id))
    db.delete(playlist)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# Add videos at the end of a playlist (the ones already inside are skipped)
@router.post("/playlists/{playlist_id}/videos", response_model=PlaylistOut)
def add_videos(
    playlist_id: int,
    body: VideoIds,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    playlist = _own_playlist(db, user, playlist_id)
    video_ids = _own_video_ids(db, user, body.video_ids)
    existing = set(
        db.scalars(select(PlaylistVideo.video_id).where(PlaylistVideo.playlist_id == playlist.id))
    )
    last = db.scalar(
        select(func.max(PlaylistVideo.position)).where(PlaylistVideo.playlist_id == playlist.id)
    )
    position = (last if last is not None else -1) + 1
    for video_id in video_ids:
        if video_id in existing:
            continue
        db.add(PlaylistVideo(playlist_id=playlist.id, video_id=video_id, position=position))
        position += 1
    db.commit()
    return _playlist_out(db, playlist)


# Takes one video out of a playlist. The video itself stays in the library.
@router.delete("/playlists/{playlist_id}/videos/{video_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_video(
    playlist_id: int,
    video_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    playlist = _own_playlist(db, user, playlist_id)
    result = db.execute(
        delete(PlaylistVideo).where(
            PlaylistVideo.playlist_id == playlist.id, PlaylistVideo.video_id == video_id
        )
    )
    if result.rowcount == 0:
        db.rollback()
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That video is not in this playlist")
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
