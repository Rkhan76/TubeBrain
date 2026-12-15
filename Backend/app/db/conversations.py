from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.models import Conversation, Message


def get_conversation(db: Session, user_id: int, conversation_id: int) -> Conversation | None:
    """Only returns the conversation if it belongs to this user (someone else's id looks like 'not found')."""
    conv = db.get(Conversation, conversation_id)
    return conv if conv and conv.user_id == user_id else None


def latest_conversation(db: Session, user_id: int) -> Conversation | None:
    return db.scalar(
        select(Conversation)
        .where(Conversation.user_id == user_id)
        .order_by(Conversation.updated_at.desc(), Conversation.id.desc())
        .limit(1)
    )


def messages_of(db: Session, conversation_id: int, limit: int | None = None) -> list[Message]:
    """Oldest first. With a limit: the LAST `limit` messages (still oldest first)."""
    stmt = select(Message).where(Message.conversation_id == conversation_id)
    if limit is None:
        return list(db.scalars(stmt.order_by(Message.id)))
    newest_first = db.scalars(stmt.order_by(Message.id.desc()).limit(limit))
    return list(reversed(list(newest_first)))


def save_turn(
    db: Session,
    user_id: int,
    conversation_id: int | None,
    question: str,
    answer: str,
    citations: list[dict],
) -> int:
    """Saves the question and its answer together (a failed or stopped answer leaves no half turn).
    Creates the conversation on the first turn. Returns the conversation id."""
    if conversation_id is None:
        conv = Conversation(user_id=user_id, title=question[:60])
        db.add(conv)
        db.flush()   # gives conv.id
    else:
        conv = db.get(Conversation, conversation_id)
        conv.updated_at = func.now()   # moves this chat to the top of "latest"

    db.add(Message(conversation_id=conv.id, user_id=user_id, role="user", content=question))
    db.add(Message(
        conversation_id=conv.id, user_id=user_id, role="assistant", content=answer, citations=citations
    ))
    db.commit()
    return conv.id
