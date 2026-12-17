# Background tasks (diagram / notes / summary) for the frontend: the chat shows a card per task and polls
# it here until it is done. Tasks are created only by the chat agent (start_task tool), not by this API.
# Every query is limited to the logged-in user's own tasks.

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.agent import tasks
from app.api.deps import get_current_user
from app.db.models import User
from app.db.session import get_db

router = APIRouter(tags=["tasks"])


class TaskOut(BaseModel):
    id: int
    type: str                    # "diagram" | "notes" | "summary"
    title: str
    status: str                  # queued -> running -> done | failed | cancelled
    progress: str | None
    error: str | None
    result: dict[str, Any] | None
    created_at: str | None
    finished_at: str | None


# Several cards poll in one request: GET /tasks?ids=1&ids=2. Without ids: the user's recent tasks.
@router.get("/tasks", response_model=list[TaskOut])
def list_tasks(
    ids: list[int] | None = Query(None),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    if ids and len(ids) > 50:
        raise HTTPException(status_code=400, detail="At most 50 ids per request")
    rows = tasks.get_tasks(db, user.id, ids) if ids else tasks.recent_tasks(db, user.id, limit=20)
    return [tasks.task_out(t) for t in rows]


@router.get("/tasks/{task_id}", response_model=TaskOut)
def get_task(task_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    task = tasks.get_task(db, user.id, task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return tasks.task_out(task)


@router.post("/tasks/{task_id}/cancel", response_model=TaskOut)
def cancel_task(task_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    task = tasks.cancel_task(db, user.id, task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return tasks.task_out(task)


@router.post("/tasks/{task_id}/retry", response_model=TaskOut)
def retry_task(task_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    try:
        task = tasks.retry_task(db, user.id, task_id)
    except tasks.TaskLimitError as e:
        raise HTTPException(status_code=429, detail=str(e))
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return tasks.task_out(task)
