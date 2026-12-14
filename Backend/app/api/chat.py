import json
import logging
from collections.abc import Iterator

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.agent.answer import answer_question, stream_answer
from app.api.deps import get_current_user
from app.db.models import User
from app.db.session import get_db
from app.providers.embedding import EmbeddingError
from app.providers.llm import LLMError, LLMRateLimited

logger = logging.getLogger(__name__)
router = APIRouter(tags=["chat"])


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=1000)
    video_ids: list[int] | None = None    # None/empty = all ready videos


class CitationOut(BaseModel):
    n: int
    video_id: int
    youtube_video_id: str | None
    source: str = "youtube"
    media_url: str | None = None
    thumbnail_url: str | None = None
    video_title: str | None
    start_sec: float
    end_sec: float
    url: str          # YouTube link that starts at that exact second
    snippet: str


class ChatResponse(BaseModel):
    answer: str
    citations: list[CitationOut]


def _rate_limit_message(e: LLMRateLimited) -> str:
    wait = f" in {int(e.retry_after_sec)} seconds" if e.retry_after_sec else " in a little while"
    return f"{e}. Please try again{wait}."


# Full answer in one go (no streaming). This is `def` (not async): embedding and LLM calls are blocking.
# TODO: conversation history.
@router.post("/chat", response_model=ChatResponse)
def chat(
    body: ChatRequest,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    try:
        return answer_question(db, user.id, body.message.strip(), body.video_ids)
    except LLMRateLimited as e:
        raise HTTPException(status_code=429, detail=_rate_limit_message(e))
    except LLMError as e:
        raise HTTPException(status_code=502, detail=str(e))
    except EmbeddingError as e:
        raise HTTPException(status_code=502, detail=f"Embedding failed: {e}")


def _sse(event: dict) -> str:
    """Server-Sent Event format: `data: {json}` followed by a blank line."""
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


# Answer in pieces (SSE). Once the stream has started the HTTP status can't change (200 has already been sent),
# so mid-stream errors become {"type": "error"} events instead of an HTTPException.
@router.post("/chat/stream")
def chat_stream(body: ChatRequest, user: User = Depends(get_current_user)):
    user_id = user.id   # read now: the generator below runs after the request's session is closed

    def events() -> Iterator[str]:
        try:
            for event in stream_answer(user_id, body.message.strip(), body.video_ids):
                yield _sse(event)
        except LLMRateLimited as e:
            yield _sse({"type": "error", "message": _rate_limit_message(e)})
        except LLMError as e:
            yield _sse({"type": "error", "message": str(e)})
        except EmbeddingError as e:
            yield _sse({"type": "error", "message": f"Embedding failed: {e}"})
        except Exception:
            logger.exception("chat stream failed")
            yield _sse({"type": "error", "message": "Something went wrong on the server"})

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        # Make sure no proxy/browser holds back the chunks in between
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
