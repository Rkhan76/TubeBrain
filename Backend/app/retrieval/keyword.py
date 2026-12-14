# Keyword search: chunks that contain the ACTUAL words of the question (Postgres full-text search).
# Better than vector search for things like names, numbers and technical terms.
#
# Note: how Postgres's 'simple' parser behaves on Hindi (Devanagari) has not been
# tested yet. If the keyword side turns out weak, vector search alone still works.

import string

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.crud import user_video_ids
from app.db.models import Chunk, Video

# Punctuation to strip from around a word (including the Hindi full stop "।")
_STRIP = string.punctuation + "।॥“”‘’"


def _or_query(text: str) -> str:
    """Converts the question's words into a tsquery: 'a' | 'b' | 'c'.
    OR is used because the whole question rarely appears word-for-word in a chunk; matching any one word is enough.
    Each word is quoted so the user's special characters (& | ! :) cannot break the query."""
    terms: list[str] = []
    for raw in text.split():
        word = raw.strip(_STRIP)
        if not word:
            continue
        quoted = "'" + word.replace("\\", "\\\\").replace("'", "''") + "'"
        if quoted not in terms:
            terms.append(quoted)
    return " | ".join(terms)


def keyword_search(
    db: Session,
    query: str,
    user_id: int,
    top_k: int = 30,
    video_ids: list[int] | None = None,
) -> list[int]:
    """Chunk ids, chunks with more/better word matches first."""
    tsquery_text = _or_query(query)
    if not tsquery_text:
        return []

    tsquery = func.to_tsquery("simple", tsquery_text)
    stmt = (
        select(Chunk.id)
        .join(Video, Video.id == Chunk.video_id)
        .where(
            Video.status == "ready",
            Chunk.video_id.in_(user_video_ids(user_id)),   # only the videos THIS user has added
            Chunk.tsv.op("@@")(tsquery),
        )
        .order_by(func.ts_rank_cd(Chunk.tsv, tsquery).desc())
        .limit(top_k)
    )
    if video_ids:
        stmt = stmt.where(Chunk.video_id.in_(video_ids))
    return list(db.scalars(stmt))
