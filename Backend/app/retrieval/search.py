# Hybrid search: vector + keyword, combined with RRF, giving citation-ready results.
# (No reranker yet; it is an open decision in DESIGN.md. It would go after fusion later.)
#
# Access control: every search is limited to the videos the given user has added. The filter lives in
# vector_search/keyword_search, so no caller (API, agent, tool) can forget it. user_id is required and
# must come from the login token, never from the request body.

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import Chunk, Video
from app.providers.embedding import get_embedder
from app.retrieval.fusion import rrf
from app.retrieval.keyword import keyword_search
from app.retrieval.vector import vector_search

CANDIDATES = 30   # this many candidates from each search; after fusion only top_k remain


@dataclass
class SearchHit:
    chunk_id: int
    video_id: int
    youtube_video_id: str | None   # empty for uploaded videos
    source: str                    # "youtube" | "upload"
    media_url: str | None
    thumbnail_url: str | None
    video_title: str | None
    text: str
    start_sec: float
    end_sec: float
    url: str   # link that starts at that same second (YouTube link, or the uploaded file with #t=)


def make_hit(video: Video, chunk_id: int, text: str, start_sec: float, end_sec: float) -> SearchHit:
    """A citable piece of a video. Used for search results, and for summary sections (chunk_id < 0)."""
    return SearchHit(
        chunk_id=chunk_id,
        video_id=video.id,
        youtube_video_id=video.youtube_video_id,
        source=video.source,
        media_url=video.media_url,
        thumbnail_url=video.thumbnail_url,
        video_title=video.title,
        text=text,
        start_sec=start_sec,
        end_sec=end_sec,
        # Citations are built in code, not by the LLM (DESIGN.md 6.5)
        url=(
            f"{video.media_url}#t={int(start_sec)}"
            if video.source == "upload"
            else f"https://youtu.be/{video.youtube_video_id}?t={int(start_sec)}"
        ),
    )


def hybrid_search(
    db: Session,
    query: str,
    user_id: int,
    top_k: int = 8,
    video_ids: list[int] | None = None,
) -> list[SearchHit]:
    query_vector = get_embedder().embed_query(query)

    by_meaning = vector_search(db, query_vector, user_id, CANDIDATES, video_ids)
    by_words = keyword_search(db, query, user_id, CANDIDATES, video_ids)
    best_ids = rrf([by_meaning, by_words])[:top_k]
    if not best_ids:
        return []

    rows = db.execute(
        select(Chunk, Video)
        .join(Video, Video.id == Chunk.video_id)
        .where(Chunk.id.in_(best_ids))
    ).all()
    by_id = {chunk.id: (chunk, video) for chunk, video in rows}

    return [   # keep the fusion order
        make_hit(video, chunk.id, chunk.text, chunk.start_sec, chunk.end_sec)
        for chunk, video in (by_id[chunk_id] for chunk_id in best_ids)
    ]
