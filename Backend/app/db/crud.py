from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from app.db.models import Chunk, Playlist, PlaylistVideo, Video, VideoTranscript


def save_ingest(db: Session, data: dict, source_url: str):
    """Saves the result of fetch_metadata to the DB. Returns: (playlist | None, videos)."""
    videos = []
    for v in data["videos"]:
        # A deleted/private video comes with id None, so skip it
        if not v["youtube_video_id"]:
            continue

        # If the video is already in the DB, don't create it again (dedup)
        video = db.scalar(
            select(Video).where(Video.youtube_video_id == v["youtube_video_id"])
        )
        if video is None:
            video = Video(**v)  # the dict keys match the column names
            db.add(video)
        videos.append(video)

    playlist = None
    if data["kind"] == "playlist":
        # If the same playlist link comes again, don't create a new playlist; update the old one
        playlist = db.scalar(select(Playlist).where(Playlist.source_url == source_url))
        if playlist is None:
            playlist = Playlist(title=data["title"], source_url=source_url)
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
