import logging

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from app.db.models import Chunk, Playlist, PlaylistVideo, UserVideo, Video, VideoTranscript


def save_ingest(db: Session, data: dict, source_url: str, user_id: int):
    """Saves the result of fetch_metadata to the DB for this user. Returns: (playlist | None, videos).

    Videos are shared by everyone: a video that already exists (added by anyone) is reused, so it is
    never transcribed/embedded twice. What is per-user is only the link (user_videos) and the playlist."""
    videos = []
    for v in data["videos"]:
        # A deleted/private video comes with id None, so skip it
        if not v["youtube_video_id"]:
            continue

        # Insert only if missing. ON CONFLICT DO NOTHING (instead of "check, then insert") so two
        # users adding the same new video at the same moment can't crash on the unique index.
        db.execute(
            pg_insert(Video).values(**v)  # the dict keys match the column names
            .on_conflict_do_nothing(index_elements=["youtube_video_id"])
        )
        video = db.scalar(
            select(Video).where(Video.youtube_video_id == v["youtube_video_id"])
        )
        videos.append(video)

    db.flush()  # the new videos have got their ids

    # This user now "has" these videos (no-op for the ones they already had)
    if videos:
        db.execute(
            pg_insert(UserVideo)
            .values([{"user_id": user_id, "video_id": video.id} for video in videos])
            .on_conflict_do_nothing()
        )

    playlist = None
    if data["kind"] == "playlist":
        # If this user adds the same playlist link again, update their old playlist, don't make a new one
        playlist = db.scalar(
            select(Playlist).where(
                Playlist.source_url == source_url, Playlist.user_id == user_id
            )
        )
        if playlist is None:
            playlist = Playlist(user_id=user_id, title=data["title"], source_url=source_url)
            db.add(playlist)
        else:
            playlist.title = data["title"]
            # videos/order may have changed, so the links will be rebuilt from scratch
            db.execute(delete(PlaylistVideo).where(PlaylistVideo.playlist_id == playlist.id))

    db.flush()  # not committed yet, but the new rows have got their ids

    if playlist:
        for position, video in enumerate(videos):
            db.add(PlaylistVideo(
                playlist_id=playlist.id, video_id=video.id, position=position
            ))

    db.commit()  # all together, or nothing (transaction)
    return playlist, videos


def user_video_ids(user_id: int):
    """Subquery: ids of the videos this user has added. Every per-user query filters with this."""
    return select(UserVideo.video_id).where(UserVideo.user_id == user_id)


def remove_video_for_user(db: Session, user_id: int, video_id: int) -> bool:
    """The user's "delete": the video disappears for THEM only (and from their playlists).
    The video, transcript and chunks stay, since other users may have it too.
    Returns False if this user never had that video."""
    result = db.execute(
        delete(UserVideo).where(UserVideo.user_id == user_id, UserVideo.video_id == video_id)
    )
    if result.rowcount == 0:
        db.rollback()
        return False
    db.execute(
        delete(PlaylistVideo).where(
            PlaylistVideo.video_id == video_id,
            PlaylistVideo.playlist_id.in_(select(Playlist.id).where(Playlist.user_id == user_id)),
        )
    )
    db.commit()
    return True


def purge_upload_if_orphan(db: Session, video_id: int) -> None:
    """An UPLOADED video is private to its uploader, so when nobody has it any more it really is deleted
    (file on Cloudinary, transcript, chunks). YouTube videos are never purged: they are shared."""
    video = db.get(Video, video_id)
    if video is None or video.source != "upload":
        return
    if db.scalar(select(UserVideo.user_id).where(UserVideo.video_id == video_id).limit(1)) is not None:
        return   # someone still has it (the same file uploaded by another user)
    public_id = video.cloudinary_public_id
    db.execute(delete(PlaylistVideo).where(PlaylistVideo.video_id == video_id))
    db.execute(delete(VideoTranscript).where(VideoTranscript.video_id == video_id))
    db.execute(delete(Video).where(Video.id == video_id))   # chunks go with it (ON DELETE CASCADE)
    db.commit()
    if public_id:
        try:
            from app.ingestion import media
            media.delete_video(public_id)
        except Exception:   # the DB is already clean; a leftover file is not worth failing the request
            logging.getLogger(__name__).exception("Could not delete %s from Cloudinary", public_id)


def claim_video(db: Session, video_id: int) -> bool:
    """Claims a video by moving it to 'transcribing', but only if it is
    currently queued or failed. The check + change happen in a single SQL UPDATE, so
    even if processing starts from two places at once, only one gets True."""
    result = db.execute(
        update(Video)
        .where(Video.id == video_id, Video.status.in_(("queued", "failed")))
        .values(
            status="transcribing",
            error_message=None,
            # clear the old counts from the previous attempt
            segment_count=None,
            chunk_count=None,
            embedded_count=None,
        )
    )
    db.commit()
    return result.rowcount == 1


def reset_stuck_videos(db: Session) -> list[int]:
    """After a server restart: videos stuck in an intermediate status (their background
    task died in the restart) are set back to 'queued'. Returns: the ids of all videos now queued.
    Note: this is only correct when a single server process is running (true for now)."""
    db.execute(
        update(Video)
        .where(Video.status.in_(("transcribing", "chunking", "embedding")))
        .values(status="queued", error_message=None)
    )
    db.commit()
    return list(db.scalars(select(Video.id).where(Video.status == "queued").order_by(Video.id)))


def set_progress(db: Session, video_id: int, **counts: int | None) -> None:
    """Updates whichever of segment_count / chunk_count / embedded_count you pass.
    The frontend polls these to show live progress."""
    allowed = {"segment_count", "chunk_count", "embedded_count"}
    if not counts.keys() <= allowed:
        raise ValueError(f"Unknown progress fields: {counts.keys() - allowed}")
    db.execute(update(Video).where(Video.id == video_id).values(**counts))
    db.commit()


def set_status(db: Session, video_id: int, status: str, error: str | None = None) -> None:
    db.execute(
        update(Video).where(Video.id == video_id).values(status=status, error_message=error)
    )
    db.commit()


def save_transcript(
    db: Session, video_id: int, source: str, language: str, segments: list[dict]
) -> None:
    """Saves the transcript. If one already exists, it is replaced (safe to re-run)."""
    row = db.get(VideoTranscript, video_id)
    if row is None:
        db.add(VideoTranscript(
            video_id=video_id, source=source, language=language, segments=segments
        ))
    else:
        row.source = source
        row.language = language
        row.segments = segments
    db.commit()


def replace_chunks(
    db: Session,
    video_id: int,
    chunks: list,               # list of chunker.ChunkData
    embeddings: list[list[float]],
    embedding_model: str,
) -> None:
    """Removes the video's old chunks and inserts the new ones, all in ONE transaction.
    If it crashes midway, the old chunks stay as they were (no half-written data),
    and re-running does not create duplicates."""
    db.execute(delete(Chunk).where(Chunk.video_id == video_id))
    db.add_all(
        Chunk(
            video_id=video_id,
            chunk_index=c.chunk_index,
            text=c.text,
            start_sec=c.start_sec,
            end_sec=c.end_sec,
            word_count=c.word_count,
            embedding=vector,
            embedding_model=embedding_model,
        )
        for c, vector in zip(chunks, embeddings, strict=True)
    )
    db.commit()
