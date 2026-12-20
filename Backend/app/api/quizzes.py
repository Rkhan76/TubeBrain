# The quiz bar of the chat: progress and score of a quiz. Quizzes are made and graded only by the chat agent
# (start_quiz / grade_answer tools), not by this API; this is read-only. Every query is limited to the
# logged-in user's own quizzes, and a question's answer is only included once that question is finished.

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.agent import quiz
from app.api.deps import get_current_user
from app.db import conversations
from app.db.models import User
from app.db.session import get_db

router = APIRouter(tags=["quizzes"])


# The quiz being played in a chat (null = none), so the bar comes back when a chat is reopened
@router.get("/conversations/{conversation_id}/quiz")
def active_quiz(
    conversation_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)
) -> dict[str, Any] | None:
    if conversations.get_conversation(db, user.id, conversation_id) is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    found = quiz.active_quiz(db, user.id, conversation_id)
    return quiz.quiz_out(found) if found else None


@router.get("/quizzes/{quiz_id}")
def get_quiz(quiz_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)) -> dict[str, Any]:
    found = quiz.get_quiz(db, user.id, quiz_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Quiz not found")
    return quiz.quiz_out(found)
