# Vector search: chunks that match the "meaning" of the question (cosine distance, pgvector).
# Different words with the same meaning in Hindi/Hinglish (like "kamai" and "income") are caught by this.

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.crud import user_video_ids
from app.db.models import Chunk, Video


def vector_search(
    db: Session,
    query_vector: list[float],
    user_id: int,
    top_k: int = 30,
    video_ids: list[int] | None = None,
) -> list[int]:
    """Chunk ids, most similar first."""
    stmt = (
        select(Chunk.id)
        .join(Video, Video.id == Chunk.video_id)
        .where(
            Video.status == "ready",   # chunks of unfinished videos do not appear in search
            Chunk.video_id.in_(user_video_ids(user_id)),   # only the videos THIS user has added
        )
        .order_by(Chunk.embedding.cosine_distance(query_vector))
        .limit(top_k)
    )
    if video_ids:
        stmt = stmt.where(Chunk.video_id.in_(video_ids))
    return list(db.scalars(stmt))
