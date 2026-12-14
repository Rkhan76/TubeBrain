from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import User
from app.db.session import get_db
from app.providers.embedding import EmbeddingError
from app.retrieval.search import hybrid_search

router = APIRouter(tags=["search"])


class HitOut(BaseModel):
    chunk_id: int
    video_id: int
    youtube_video_id: str | None
    video_title: str | None
    text: str
    start_sec: float
    end_sec: float
    url: str


# GET /search?q=...&top_k=8&video_ids=1&video_ids=2
# This is `def` (not async): the embedding model does blocking work on the CPU.
@router.get("/search", response_model=list[HitOut])
def search(
    q: str = Query(..., min_length=1, max_length=500),
    top_k: int = Query(8, ge=1, le=20),
    video_ids: list[int] | None = Query(None),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    try:
        return hybrid_search(db, q.strip(), user.id, top_k=top_k, video_ids=video_ids)
    except EmbeddingError as e:
        raise HTTPException(status_code=502, detail=f"Embedding failed: {e}")
