# ---------------------------------------------------------------
# Background tasks: the "multi-agent" part.
#
# The chat agent (orchestrator) calls start_task -> create_task() puts a row in `tasks` and hands it to
# a thread pool -> it returns at once, the chat agent does NOT wait. A worker agent (workers.py) does the
# job in the background and writes progress/result into the row. The frontend polls the row.
#
# Guardrails here, all enforced in code (never by the prompt):
#   - only known task types (TASK_TYPES); the worker for each type is fixed in workers.py
#   - per-user limits: tasks running at once, tasks per 24 hours
#   - dedup: the same request (type + videos + topic + language) reuses a finished result
#   - cancel and a time limit, checked by the worker between steps (TaskHandle)
#   - a server restart puts unfinished tasks back in the queue (recover_tasks)
# ---------------------------------------------------------------

import hashlib
import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.models import Task
from app.db.session import SessionLocal
from app.providers.llm import LLMError, LLMRateLimited

logger = logging.getLogger(__name__)

TASK_TYPES = ("diagram", "notes", "summary")
TYPE_LABELS = {"diagram": "Diagram", "notes": "Notes", "summary": "Summary"}
ACTIVE = ("queued", "running")

# One pool for the whole server: at most TASK_WORKERS tasks run at the same time, the rest wait queued
_pool = ThreadPoolExecutor(max_workers=settings.task_workers, thread_name_prefix="task")


class TaskLimitError(Exception):
    """The user hit a limit (too many running, daily quota). The message is shown to the user."""


class TaskCancelled(Exception):
    pass


class TaskTimedOut(Exception):
    pass


def _now() -> datetime:
    return datetime.now(timezone.utc)


def make_cache_key(task_type: str, video_ids: list[int], topic: str, language: str) -> str:
    raw = json.dumps([task_type, sorted(video_ids), " ".join(topic.lower().split()), language])
    return hashlib.sha256(raw.encode()).hexdigest()


def task_out(task: Task) -> dict:
    """The shape the API and chat events use (matches TaskOut in app/api/tasks.py)."""
    return {
        "id": task.id,
        "type": task.type,
        "title": task.title,
        "status": task.status,
        "progress": task.progress,
        "error": task.error,
        "result": task.result,
        "created_at": task.created_at.isoformat() if task.created_at else None,
        "finished_at": task.finished_at.isoformat() if task.finished_at else None,
    }


# ---------- creating ----------

def create_task(
    db: Session,
    user_id: int,
    conversation_id: int | None,
    task_type: str,
    title: str,
    topic: str,
    video_ids: list[int],
    language: str,
) -> tuple[Task, bool]:
    """Returns (task, reused). reused=True: an identical task already exists (running or done), nothing new
    was started. Raises TaskLimitError if the user is over a limit. video_ids must already be checked
    (owned by the user, ready); the worker checks them again anyway."""
    if task_type not in TASK_TYPES:   # the tool schema says the same, but the LLM's word is never enough
        raise ValueError(f"Unknown task type: {task_type}")
    key = make_cache_key(task_type, video_ids, topic, language)

    # 1. This user already asked for exactly this: show that one again
    mine = db.scalar(
        select(Task)
        .where(Task.user_id == user_id, Task.cache_key == key, Task.status.in_(("queued", "running", "done")))
        .order_by(Task.id.desc())
        .limit(1)
    )
    if mine:
        return mine, True

    # 2. Limits (only for work that will really run)
    running = db.scalar(
        select(func.count()).select_from(Task).where(Task.user_id == user_id, Task.status.in_(ACTIVE))
    ) or 0
    if running >= settings.task_max_running_per_user:
        raise TaskLimitError(
            f"You already have {running} tasks in progress. Wait for one to finish (or cancel one) first."
        )
    today = db.scalar(
        select(func.count()).select_from(Task)
        .where(Task.user_id == user_id, Task.created_at > _now() - timedelta(days=1))
    ) or 0
    if today >= settings.task_daily_limit:
        raise TaskLimitError(f"Daily limit reached ({settings.task_daily_limit} tasks per 24 hours).")

    task = Task(
        user_id=user_id,
        conversation_id=conversation_id,
        type=task_type,
        title=title[:200],
        input={"topic": topic, "video_ids": video_ids, "language": language},
        cache_key=key,
        status="queued",
        progress="Waiting to start",
    )

    # 3. Another user already made exactly this from the same (shared) videos: copy the result, no LLM calls.
    #    The worker only ever reads the videos' transcripts, so the result holds nothing private to that user.
    other = db.scalar(
        select(Task).where(Task.cache_key == key, Task.status == "done").order_by(Task.id.desc()).limit(1)
    )
    if other:
        task.status, task.result, task.progress = "done", other.result, None
        task.started_at = task.finished_at = _now()

    db.add(task)
    db.commit()
    db.refresh(task)
    if task.status == "queued":
        submit(task.id)
    return task, False


def submit(task_id: int) -> None:
    _pool.submit(_run, task_id)


# ---------- running ----------

class TaskHandle:
    """Given to the worker. progress() reports what it is doing; check() raises if the user cancelled or
    the time is up. Workers call one of them between steps, so a task never runs past its limit by
    more than one LLM call. Safe to call from several threads (each call uses its own DB session)."""

    def __init__(self, task_id: int, meta: dict | None = None):
        self.task_id = task_id
        # Whose LLM calls these are, for the token usage records: {"user_id", "kind", "task_id", ...}
        self.meta = meta or {"kind": "other", "task_id": task_id}
        self.deadline = time.monotonic() + settings.task_timeout_sec

    def seconds_left(self) -> float:
        return max(0.0, self.deadline - time.monotonic())

    def check(self) -> None:
        if time.monotonic() > self.deadline:
            raise TaskTimedOut()
        with SessionLocal() as db:
            if db.scalar(select(Task.status).where(Task.id == self.task_id)) == "cancelled":
                raise TaskCancelled()

    def progress(self, text: str) -> None:
        self.check()
        with SessionLocal() as db:
            db.execute(
                update(Task).where(Task.id == self.task_id, Task.status == "running").values(progress=text[:200])
            )
            db.commit()


def _finish(task_id: int, **values) -> None:
    with SessionLocal() as db:
        # Never overwrite a cancel that arrived while the worker was finishing
        db.execute(
            update(Task)
            .where(Task.id == task_id, Task.status == "running")
            .values(finished_at=_now(), progress=None, **values)
        )
        db.commit()


def _run(task_id: int) -> None:
    from app.agent import workers   # here, not at the top: workers imports the tools, which import this file

    # Claim: queued -> running in one UPDATE, so a task can never run twice
    with SessionLocal() as db:
        task = db.scalar(
            update(Task)
            .where(Task.id == task_id, Task.status == "queued")
            .values(status="running", started_at=_now(), progress="Starting")
            .returning(Task)
        )
        db.commit()
        if task is None:
            return   # cancelled while queued, or already taken
        task_type, user_id, task_input = task.type, task.user_id, dict(task.input)
        meta = {"user_id": user_id, "kind": f"task:{task_type}", "task_id": task_id,
                "conversation_id": task.conversation_id}

    handle = TaskHandle(task_id, meta)
    try:
        result = workers.run(task_type, user_id, task_input, handle)
        _finish(task_id, status="done", result=result)
    except TaskCancelled:
        logger.info("Task %s cancelled", task_id)
    except TaskTimedOut:
        _finish(task_id, status="failed", error="This took too long and was stopped. Try fewer videos or a narrower topic.")
    except LLMRateLimited as e:
        _finish(task_id, status="failed", error=f"{e}. Please retry in a little while.")
    except (LLMError, ValueError) as e:
        _finish(task_id, status="failed", error=str(e)[:500])
    except Exception:
        logger.exception("Task %s crashed", task_id)
        _finish(task_id, status="failed", error="Something went wrong while making this. Please retry.")


# ---------- reading / user actions ----------

def _expire_stale(db: Session, user_id: int) -> None:
    """A running task whose heartbeat stopped well past the time limit is dead (e.g. its thread hung on
    the network): mark it failed so the UI stops waiting forever."""
    limit = _now() - timedelta(seconds=settings.task_timeout_sec + 120)
    db.execute(
        update(Task)
        .where(Task.user_id == user_id, Task.status == "running", Task.updated_at < limit)
        .values(status="failed", error="This task stopped responding.", finished_at=_now(), progress=None)
    )
    db.commit()


def get_tasks(db: Session, user_id: int, ids: list[int]) -> list[Task]:
    _expire_stale(db, user_id)
    return list(db.scalars(select(Task).where(Task.user_id == user_id, Task.id.in_(ids)).order_by(Task.id)))


def get_task(db: Session, user_id: int, task_id: int) -> Task | None:
    tasks = get_tasks(db, user_id, [task_id])
    return tasks[0] if tasks else None


def recent_tasks(db: Session, user_id: int, limit: int = 10) -> list[Task]:
    _expire_stale(db, user_id)
    return list(db.scalars(
        select(Task).where(Task.user_id == user_id).order_by(Task.id.desc()).limit(limit)
    ))


def cancel_task(db: Session, user_id: int, task_id: int) -> Task | None:
    """Queued or running -> cancelled. A running worker notices at its next check() and stops."""
    task = get_task(db, user_id, task_id)
    if task is None:
        return None
    if task.status in ACTIVE:
        task.status, task.progress, task.finished_at = "cancelled", None, _now()
        db.commit()
    return task


def retry_task(db: Session, user_id: int, task_id: int) -> Task | None:
    """Runs a failed or cancelled task again (same input). Raises TaskLimitError like create_task."""
    task = get_task(db, user_id, task_id)
    if task is None or task.status not in ("failed", "cancelled"):
        return task
    running = db.scalar(
        select(func.count()).select_from(Task).where(Task.user_id == user_id, Task.status.in_(ACTIVE))
    ) or 0
    if running >= settings.task_max_running_per_user:
        raise TaskLimitError(f"You already have {running} tasks in progress. Wait for one to finish first.")
    task.status, task.error, task.result, task.progress = "queued", None, None, "Waiting to start"
    task.started_at = task.finished_at = None
    db.commit()
    submit(task.id)
    return task


def recover_tasks() -> None:
    """Server start: the threads of unfinished tasks died with the old process. Queue them again."""
    with SessionLocal() as db:
        db.execute(update(Task).where(Task.status == "running").values(status="queued", progress="Restarting"))
        db.commit()
        ids = list(db.scalars(select(Task.id).where(Task.status == "queued").order_by(Task.id)))
    if ids:
        logger.info("Re-queuing unfinished tasks: %s", ids)
    for task_id in ids:
        submit(task_id)
