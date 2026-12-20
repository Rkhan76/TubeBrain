from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.agent import quiz as quizzes
from app.db.models import Conversation, Message, Task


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
    task_ids: list[int] | None = None,
    quiz_ids: list[int] | None = None,
) -> int:
    """Saves the question and its answer together (a failed or stopped answer leaves no half turn).
    Creates the conversation on the first turn. Returns the conversation id.
    task_ids: background tasks this answer started (their cards are shown again when the chat is reopened)."""
    if conversation_id is None:
        conv = Conversation(user_id=user_id, title=question[:60])
        db.add(conv)
        db.flush()   # gives conv.id
    else:
        conv = db.get(Conversation, conversation_id)
        conv.updated_at = func.now()   # moves this chat to the top of "latest"

    db.add(Message(conversation_id=conv.id, user_id=user_id, role="user", content=question))
    db.add(Message(
        conversation_id=conv.id, user_id=user_id, role="assistant", content=answer, citations=citations,
        task_ids=task_ids or None,
    ))
    db.commit()
    if task_ids:
        # Tasks started in a brand-new chat had no conversation id yet: link them now
        db.execute(
            update(Task).where(Task.id.in_(task_ids), Task.user_id == user_id, Task.conversation_id.is_(None))
            .values(conversation_id=conv.id)
        )
        db.commit()
    if quiz_ids:
        quizzes.link_to_conversation(db, user_id, quiz_ids, conv.id)
    return conv.id


def list_conversations(
    db: Session, user_id: int, q: str | None = None, limit: int = 10, offset: int = 0
) -> tuple[list[Conversation], int]:
    """One page of the user's chats, most recently used first, plus the total number of matching chats.
    With q: only chats whose title or any message contains it (case-insensitive)."""
    stmt = select(Conversation).where(Conversation.user_id == user_id)
    if q and q.strip():
        # % and _ are wildcards in LIKE; escape them so the user's text is matched literally
        like = "%" + q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        in_messages = (
            select(Message.id)
            .where(Message.conversation_id == Conversation.id, Message.content.ilike(like, escape="\\"))
            .exists()
        )
        stmt = stmt.where(Conversation.title.ilike(like, escape="\\") | in_messages)
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    page = db.scalars(
        stmt.order_by(Conversation.updated_at.desc(), Conversation.id.desc()).limit(limit).offset(offset)
    )
    return list(page), total


def rename_conversation(db: Session, user_id: int, conversation_id: int, title: str) -> Conversation | None:
    conv = get_conversation(db, user_id, conversation_id)
    if conv is None:
        return None
    conv.title = title
    db.commit()   # updated_at moves too (onupdate), so a renamed chat counts as recently used
    return conv


def delete_conversation(db: Session, user_id: int, conversation_id: int) -> bool:
    """Deletes the chat and its messages (ON DELETE CASCADE). False if it is not this user's."""
    conv = get_conversation(db, user_id, conversation_id)
    if conv is None:
        return False
    db.delete(conv)
    db.commit()
    return True
