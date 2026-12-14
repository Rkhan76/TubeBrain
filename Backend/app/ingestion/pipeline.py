# ---------------------------------------------------------------
# Purpose of this file: process one video step by step and update the
# status + progress counts at every step (the frontend shows exactly these).
#
#   queued -> transcribing -> chunking -> embedding -> ready      (failure anywhere: failed)
#
# This function runs in the background after the request, so it creates its own
# DB session (the request's session is already closed by then).
# When a Redis worker is added later, this same function will be called from there.
# ---------------------------------------------------------------

import logging
from dataclasses import asdict

from app.db import crud
from app.db.models import Video, VideoTranscript
from app.db.session import SessionLocal
from app.ingestion.chunker import chunk_segments
from app.ingestion.transcribe import TranscriptionFailed, transcribe_upload
from app.ingestion.transcript import NoCaptionsAvailable, get_transcript
from app.ingestion.youtube import FetchFailed
from app.providers.embedding import EmbeddingError, get_embedder

logger = logging.getLogger(__name__)

# Embedding is done in batches of this many chunks. Progress is updated after each batch
# (smaller batch = more frequent updates, but slightly more overhead).
EMBED_BATCH = 8


def process_video(video_id: int) -> None:
    db = SessionLocal()
    try:
        # First "claim" the video. If someone else already took it (or it is ready/processing),
        # just return quietly and do nothing again.
        if not crud.claim_video(db, video_id):
            return

        video = db.get(Video, video_id)

        # --- 1. Transcript ---
        # If it is already in the DB (fetched last time, but a later step failed), we do not
        # fetch it from YouTube again. That is the benefit of saving the transcript first.
        saved = db.get(VideoTranscript, video_id)
        if saved is not None:
            segments = saved.segments
        else:
            try:
                if video.source == "upload":
                    # The user's own file: speech-to-text (Whisper) instead of YouTube captions
                    transcript = transcribe_upload(video.cloudinary_public_id, video.duration_sec)
                else:
                    transcript = get_transcript(video.youtube_video_id)
            except TranscriptionFailed as e:
                crud.set_status(db, video_id, "failed", f"Could not transcribe the video: {e}")
                return
            except NoCaptionsAvailable:
                crud.set_status(
                    db, video_id, "failed",
                    "This video has no captions available (file upload fallback is not built yet)",
                )
                return
            except FetchFailed as e:
                crud.set_status(db, video_id, "failed", f"Could not fetch the transcript from YouTube: {e}")
                return

            segments = [asdict(s) for s in transcript.segments]
            crud.save_transcript(
                db, video_id,
                source=transcript.source,
                language=transcript.language,
                segments=segments,
            )
        crud.set_progress(db, video_id, segment_count=len(segments))

        # --- 2. Chunking ---
        crud.set_status(db, video_id, "chunking")
        chunks = chunk_segments(segments)
        if not chunks:
            crud.set_status(db, video_id, "failed", "No chunks could be made from the transcript")
            return
        crud.set_progress(db, video_id, chunk_count=len(chunks))

        # --- 3. Embedding (in batches, progress after each batch) ---
        crud.set_progress(db, video_id, embedded_count=0)
        crud.set_status(db, video_id, "embedding")
        embedder = get_embedder()
        vectors: list[list[float]] = []
        try:
            for i in range(0, len(chunks), EMBED_BATCH):
                batch = chunks[i : i + EMBED_BATCH]
                vectors.extend(embedder.embed_documents([c.text for c in batch]))
                crud.set_progress(db, video_id, embedded_count=len(vectors))
        except EmbeddingError as e:
            crud.set_status(db, video_id, "failed", f"Embedding failed: {e}")
            return

        # --- 4. Store + ready ---
        crud.replace_chunks(db, video_id, chunks, vectors, embedder.model_name)
        crud.set_status(db, video_id, "ready")

    except Exception as e:
        # Any unexpected error: mark the video as failed so it does not
        # stay stuck in an intermediate status forever.
        logger.exception("process_video failed for video_id=%s", video_id)
        db.rollback()
        crud.set_status(db, video_id, "failed", f"Internal error: {e}")
    finally:
        db.close()
