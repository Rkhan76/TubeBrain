import json
import logging
from collections.abc import Iterator
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.agent.loop import answer_question, run_agent
from app.api.deps import get_current_user
from app.core.config import settings
from app.db import conversations
from app.db.models import User
from app.db.session import SessionLocal, get_db
from app.providers.embedding import EmbeddingError
from app.providers.llm import LLMError, LLMRateLimited

logger = logging.getLogger(__name__)
router = APIRouter(tags=["chat"])


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=1000)
    video_ids: list[int] | None = None    # None/empty = all ready videos
    conversation_id: int | None = None    # None = start a new conversation
    # True: the model may add general knowledge (labelled, after the videos' answer) when the videos
    # don't cover something. False: answers come only from the videos.
    allow_general: bool = True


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
    task_ids: list[int] = []   # background tasks this answer started (poll them at /tasks)
    quiz_ids: list[int] = []
    conversation_id: int


class MessageOut(BaseModel):
    role: str
    content: str
    citations: list[CitationOut] = []
    task_ids: list[int] = []


class ConversationOut(BaseModel):
    id: int
    messages: list[MessageOut]


def _rate_limit_message(e: LLMRateLimited) -> str:
    wait = f" in {int(e.retry_after_sec)} seconds" if e.retry_after_sec else " in a little while"
    return f"{e}. Please try again{wait}."


def _load_history(db: Session, user_id: int, conversation_id: int | None) -> list[dict[str, str]]:
    """The last N messages of the conversation (oldest first) as role/content, ready for the LLM.
    A new conversation has none. Someone else's (or a missing) conversation is a 404."""
    if conversation_id is None:
        return []
    if conversations.get_conversation(db, user_id, conversation_id) is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    rows = conversations.messages_of(db, conversation_id, limit=settings.chat_history_messages)
    return [{"role": m.role, "content": m.content} for m in rows]


class ConversationSummary(BaseModel):
    id: int
    title: str | None
    updated_at: datetime


def _conversation_out(db: Session, conv) -> dict:
    return {
        "id": conv.id,
        "messages": [
            {"role": m.role, "content": m.content, "citations": m.citations or [], "task_ids": m.task_ids or []}
            for m in conversations.messages_of(db, conv.id)
        ],
    }


class RenameRequest(BaseModel):
    title: str = Field(min_length=1, max_length=120)


class ConversationPage(BaseModel):
    items: list[ConversationSummary]
    total: int   # all matching chats, not just this page


# One page of the user's chats (newest first), for the history list.
# ?q= searches titles and message text. ?page=1.. and ?page_size= choose the page.
@router.get("/conversations", response_model=ConversationPage)
def list_conversations(
    q: str | None = Query(None, max_length=100),
    page: int = Query(1, ge=1),
    page_size: int = Query(10, ge=1, le=50),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    items, total = conversations.list_conversations(
        db, user.id, q, limit=page_size, offset=(page - 1) * page_size
    )
    return {"items": items, "total": total}


@router.patch("/conversations/{conversation_id}", response_model=ConversationSummary)
def rename_conversation(
    conversation_id: int,
    body: RenameRequest,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Title can't be empty")
    conv = conversations.rename_conversation(db, user.id, conversation_id, title)
    if conv is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return conv


# The conversation the user was in last, so a page refresh brings the chat back. null = no chat yet.
# (Declared before /conversations/{id}, so "latest" is not read as an id.)
@router.get("/conversations/latest", response_model=ConversationOut | None)
def latest_conversation(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    conv = conversations.latest_conversation(db, user.id)
    return _conversation_out(db, conv) if conv else None


@router.get("/conversations/{conversation_id}", response_model=ConversationOut)
def get_conversation(
    conversation_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    conv = conversations.get_conversation(db, user.id, conversation_id)
    if conv is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return _conversation_out(db, conv)


@router.delete("/conversations/{conversation_id}", status_code=204)
def delete_conversation(
    conversation_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    if not conversations.delete_conversation(db, user.id, conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")


# Full answer in one go (no streaming). This is `def` (not async): embedding and LLM calls are blocking.
@router.post("/chat", response_model=ChatResponse)
def chat(
    body: ChatRequest,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    question = body.message.strip()
    history = _load_history(db, user.id, body.conversation_id)
    try:
        result = answer_question(
            user.id, question, body.video_ids, history, body.allow_general, body.conversation_id
        )
        conversation_id = conversations.save_turn(
            db, user.id, body.conversation_id, question, result["answer"], result["citations"], result["task_ids"],
            result["quiz_ids"],
        )
        return {**result, "conversation_id": conversation_id}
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
    question = body.message.strip()
    # Loaded BEFORE the stream starts, so a bad conversation_id can still be a normal 404
    with SessionLocal() as db:
        history = _load_history(db, user_id, body.conversation_id)

    def events() -> Iterator[str]:
        parts: list[str] = []
        try:
            for event in run_agent(
                user_id, question, body.video_ids, history, body.allow_general, body.conversation_id
            ):
                if event["type"] == "delta":
                    parts.append(event["text"])
                elif event["type"] == "done":
                    # The whole turn is saved only now, once the answer is complete
                    with SessionLocal() as db:
                        event["conversation_id"] = conversations.save_turn(
                            db, user_id, body.conversation_id, question, "".join(parts),
                            event["citations"], event["task_ids"], event["quiz_ids"],
                        )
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
