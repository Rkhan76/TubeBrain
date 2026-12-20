# ---------------------------------------------------------------
# The admin panel's API. Every route needs role "admin" (require_admin reads it from the database on each
# request). Almost everything here is read-only; the few actions (change a role, cancel/retry a task,
# reprocess a video) are written to app_events, so there is a record of who did what.
# ---------------------------------------------------------------

from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.agent import tasks as task_service
from app.api.deps import require_admin
from app.core import telemetry
from app.core.config import settings
from app.db.models import (
    AgentRun, ApiLog, AppEvent, Conversation, LlmUsage, Task, User, UserVideo, Video,
)
from app.db.session import get_db
from app.ingestion.pipeline import process_video

router = APIRouter(prefix="/admin", tags=["admin"], dependencies=[Depends(require_admin)])


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _since(days: int) -> datetime:
    return datetime.now(timezone.utc) - timedelta(days=days)


def _audit(admin: User, message: str) -> None:
    telemetry.log_event("info", "admin", f"{admin.email}: {message}", user_id=admin.id)


# ---------- usage numbers shared by overview and usage ----------

def _usage_row(calls, prompt, completion, audio=0.0) -> dict:
    prompt, completion = int(prompt or 0), int(completion or 0)
    return {
        "calls": int(calls or 0),
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": prompt + completion,
        "audio_sec": float(audio or 0),
        "cost": round(telemetry.estimate_cost(prompt, completion), 4),
    }


_SUMS = (
    func.count(LlmUsage.id),
    func.coalesce(func.sum(LlmUsage.prompt_tokens), 0),
    func.coalesce(func.sum(LlmUsage.completion_tokens), 0),
    func.coalesce(func.sum(LlmUsage.audio_sec), 0),
)


def _daily_series(db: Session, days: int) -> list[dict]:
    """One entry per day (UTC) for the last `days` days, with zeros for quiet days so the chart has no gaps."""
    day = func.date(func.timezone("UTC", LlmUsage.created_at))
    rows = db.execute(
        select(day, *_SUMS, func.count(LlmUsage.id).filter(LlmUsage.status != "ok"))
        .where(LlmUsage.created_at >= _since(days)).group_by(day)
    ).all()
    by_day = {r[0]: r for r in rows}
    today = datetime.now(timezone.utc).date()
    series = []
    for i in range(days - 1, -1, -1):
        d = today - timedelta(days=i)
        r = by_day.get(d)
        entry = _usage_row(r[1], r[2], r[3], r[4]) if r else _usage_row(0, 0, 0)
        series.append({"day": d.isoformat(), **entry, "failed_calls": int(r[5]) if r else 0})
    return series


# ---------- overview ----------

@router.get("/overview")
def overview(days: int = Query(7, ge=1, le=90), db: Session = Depends(get_db)):
    since = _since(days)
    today_start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)

    def usage(*where) -> dict:
        return _usage_row(*db.execute(select(*_SUMS).where(*where)).one())

    failed = lambda status: db.scalar(  # noqa: E731
        select(func.count()).select_from(LlmUsage).where(LlmUsage.created_at >= since, LlmUsage.status == status)
    ) or 0

    day_ago = _since(1)
    return {
        "users": {
            "total": db.scalar(select(func.count()).select_from(User)) or 0,
            "new": db.scalar(select(func.count()).select_from(User).where(User.created_at >= since)) or 0,
            "admins": db.scalar(select(func.count()).select_from(User).where(User.role == "admin")) or 0,
        },
        "videos": dict(db.execute(select(Video.status, func.count()).group_by(Video.status)).all()),
        "tasks": dict(db.execute(
            select(Task.status, func.count()).where(Task.created_at >= since).group_by(Task.status)
        ).all()),
        "usage": {
            "today": usage(LlmUsage.created_at >= today_start),
            "period": usage(LlmUsage.created_at >= since),
            "rate_limited": failed("rate_limited"),
            "errors": failed("error"),
        },
        "errors_24h": {
            "events": db.scalar(
                select(func.count()).select_from(AppEvent).where(AppEvent.created_at >= day_ago, AppEvent.level == "error")
            ) or 0,
            "server_errors": db.scalar(
                select(func.count()).select_from(ApiLog).where(ApiLog.created_at >= day_ago, ApiLog.status >= 500)
            ) or 0,
        },
        "series": _daily_series(db, days),
        "config": {
            "llm_model": settings.llm_model,
            "embedding_model": settings.embedding_model,
            "agent_max_steps": settings.agent_max_steps,
            "task_workers": settings.task_workers,
            "task_llm_concurrency": settings.task_llm_concurrency,
            "show_questions": settings.admin_show_questions,
            "price_in_per_m": settings.llm_price_in_per_m,
            "price_out_per_m": settings.llm_price_out_per_m,
            "log_retention_days": settings.log_retention_days,
        },
    }


# ---------- usage ----------

@router.get("/usage")
def usage_breakdown(days: int = Query(14, ge=1, le=365), db: Session = Depends(get_db)):
    since = _since(days)

    def grouped(column, limit: int = 50) -> list[dict]:
        rows = db.execute(
            select(column, *_SUMS).where(LlmUsage.created_at >= since)
            .group_by(column).order_by(func.sum(LlmUsage.total_tokens).desc().nullslast()).limit(limit)
        ).all()
        return [{"key": r[0], **_usage_row(r[1], r[2], r[3], r[4])} for r in rows]

    top_users = db.execute(
        select(LlmUsage.user_id, User.email, *_SUMS)
        .outerjoin(User, User.id == LlmUsage.user_id)
        .where(LlmUsage.created_at >= since)
        .group_by(LlmUsage.user_id, User.email)
        .order_by(func.sum(LlmUsage.total_tokens).desc().nullslast())
        .limit(20)
    ).all()
    return {
        "days": days,
        "series": _daily_series(db, days),
        "by_kind": grouped(LlmUsage.kind),
        "by_model": grouped(LlmUsage.model),
        "by_status": grouped(LlmUsage.status),
        "top_users": [
            # user_id None = work not done for one user (speech-to-text of a shared video)
            {"user_id": r[0], "email": r[1] or "(system)", **_usage_row(r[2], r[3], r[4], r[5])}
            for r in top_users
        ],
    }


# ---------- logs ----------

@router.get("/logs/requests")
def request_logs(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    status_min: int | None = Query(None, ge=100, le=599),
    path: str | None = Query(None, max_length=100),
    method: str | None = Query(None, max_length=8),
    user_id: int | None = None,
    db: Session = Depends(get_db),
):
    where = []
    if status_min:
        where.append(ApiLog.status >= status_min)
    if path:
        where.append(ApiLog.path.ilike(f"%{path}%"))
    if method:
        where.append(ApiLog.method == method.upper())
    if user_id:
        where.append(ApiLog.user_id == user_id)
    total = db.scalar(select(func.count()).select_from(ApiLog).where(*where)) or 0
    rows = db.execute(
        select(ApiLog, User.email).outerjoin(User, User.id == ApiLog.user_id)
        .where(*where).order_by(ApiLog.id.desc()).limit(limit).offset(offset)
    ).all()
    return {
        "total": total,
        "items": [
            {"id": r.id, "created_at": _iso(r.created_at), "method": r.method, "path": r.path,
             "status": r.status, "duration_ms": r.duration_ms, "user_id": r.user_id, "email": email}
            for r, email in rows
        ],
    }


@router.get("/logs/events")
def event_logs(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    level: Literal["info", "warning", "error"] | None = None,
    source: str | None = Query(None, max_length=80),
    db: Session = Depends(get_db),
):
    where = []
    if level:
        where.append(AppEvent.level == level)
    if source:
        where.append(AppEvent.source.ilike(f"%{source}%"))
    total = db.scalar(select(func.count()).select_from(AppEvent).where(*where)) or 0
    rows = db.scalars(select(AppEvent).where(*where).order_by(AppEvent.id.desc()).limit(limit).offset(offset))
    return {
        "total": total,
        "items": [
            {"id": e.id, "created_at": _iso(e.created_at), "level": e.level, "source": e.source,
             "message": e.message, "detail": e.detail, "user_id": e.user_id}
            for e in rows
        ],
    }


# ---------- agent runs ----------

def _run_out(run: AgentRun, email: str | None, calls, tokens) -> dict:
    return {
        "id": run.id, "created_at": _iso(run.created_at), "user_id": run.user_id, "email": email,
        "conversation_id": run.conversation_id, "question": run.question, "question_chars": run.question_chars,
        "tools": run.tools or [], "steps": run.steps, "outcome": run.outcome, "error": run.error,
        "duration_ms": run.duration_ms, "llm_calls": int(calls or 0), "total_tokens": int(tokens or 0),
    }


@router.get("/runs")
def runs(
    limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0),
    outcome: str | None = Query(None, max_length=16),
    user_id: int | None = None,
    db: Session = Depends(get_db),
):
    per_run = (
        select(LlmUsage.run_id, func.count().label("calls"), func.sum(LlmUsage.total_tokens).label("tokens"))
        .where(LlmUsage.run_id.is_not(None)).group_by(LlmUsage.run_id).subquery()
    )
    where = []
    if outcome:
        where.append(AgentRun.outcome == outcome)
    if user_id:
        where.append(AgentRun.user_id == user_id)
    total = db.scalar(select(func.count()).select_from(AgentRun).where(*where)) or 0
    rows = db.execute(
        select(AgentRun, User.email, per_run.c.calls, per_run.c.tokens)
        .outerjoin(User, User.id == AgentRun.user_id)
        .outerjoin(per_run, per_run.c.run_id == AgentRun.id)
        .where(*where).order_by(AgentRun.id.desc()).limit(limit).offset(offset)
    ).all()
    return {"total": total, "items": [_run_out(*r) for r in rows]}


@router.get("/runs/{run_id}")
def run_detail(run_id: int, db: Session = Depends(get_db)):
    run = db.get(AgentRun, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    email = db.scalar(select(User.email).where(User.id == run.user_id)) if run.user_id else None
    calls = list(db.scalars(select(LlmUsage).where(LlmUsage.run_id == run_id).order_by(LlmUsage.id)))
    out = _run_out(run, email, len(calls), sum(c.total_tokens for c in calls))
    out["calls"] = [
        {"id": c.id, "created_at": _iso(c.created_at), "model": c.model, "status": c.status,
         "prompt_tokens": c.prompt_tokens, "completion_tokens": c.completion_tokens,
         "latency_ms": c.latency_ms, "error": c.error}
        for c in calls
    ]
    return out


# ---------- users and roles ----------

@router.get("/users")
def users(
    q: str | None = Query(None, max_length=100),
    limit: int = Query(100, ge=1, le=300),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
    def count_of(model, column):
        return select(func.count()).select_from(model).where(column == User.id).correlate(User).scalar_subquery()

    tokens_30d = (
        select(func.coalesce(func.sum(LlmUsage.total_tokens), 0)).where(
            LlmUsage.user_id == User.id, LlmUsage.created_at >= _since(30)
        ).correlate(User).scalar_subquery()
    )
    last_active = (
        select(func.max(LlmUsage.created_at)).where(LlmUsage.user_id == User.id).correlate(User).scalar_subquery()
    )
    where = [User.email.ilike(f"%{q.strip().lower()}%")] if q and q.strip() else []
    total = db.scalar(select(func.count()).select_from(User).where(*where)) or 0
    rows = db.execute(
        select(
            User,
            count_of(UserVideo, UserVideo.user_id).label("videos"),
            count_of(Conversation, Conversation.user_id).label("chats"),
            count_of(Task, Task.user_id).label("tasks"),
            tokens_30d.label("tokens_30d"),
            last_active.label("last_active"),
        ).where(*where).order_by(User.id).limit(limit).offset(offset)
    ).all()
    return {
        "total": total,
        "items": [
            {"id": u.id, "email": u.email, "role": u.role, "created_at": _iso(u.created_at),
             "videos": v, "chats": c, "tasks": t, "tokens_30d": int(tok), "last_active": _iso(last)}
            for u, v, c, t, tok, last in rows
        ],
    }


class RoleIn(BaseModel):
    role: Literal["user", "admin"]


@router.patch("/users/{user_id}/role")
def set_role(user_id: int, body: RoleIn, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    """Make someone an admin, or take it away. You cannot change your own role: that way an admin can never
    lock everyone out by accident (and there is always at least one admin left)."""
    if user_id == admin.id:
        raise HTTPException(status_code=400, detail="You can't change your own role. Ask another admin.")
    # Lock the admin rows, so two admins demoting each other at the same moment cannot leave zero admins
    admins = list(db.scalars(select(User).where(User.role == "admin").with_for_update()))
    target = db.get(User, user_id)
    if target is None:
        raise HTTPException(status_code=404, detail="User not found")
    if target.role == body.role:
        return {"id": target.id, "email": target.email, "role": target.role}
    if body.role == "user" and len([a for a in admins if a.id != target.id]) < 1:
        raise HTTPException(status_code=400, detail="There must be at least one admin")
    old, target.role = target.role, body.role
    db.commit()
    _audit(admin, f"changed the role of {target.email} from {old} to {target.role}")
    return {"id": target.id, "email": target.email, "role": target.role}


# ---------- tasks ----------

@router.get("/tasks")
def all_tasks(
    status: str | None = Query(None, max_length=16),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
    where = [Task.status == status] if status else []
    total = db.scalar(select(func.count()).select_from(Task).where(*where)) or 0
    rows = db.execute(
        select(Task, User.email).join(User, User.id == Task.user_id)
        .where(*where).order_by(Task.id.desc()).limit(limit).offset(offset)
    ).all()
    now = datetime.now(timezone.utc)
    return {
        "total": total,
        "items": [
            {"id": t.id, "user_id": t.user_id, "email": email, "type": t.type, "title": t.title,
             "status": t.status, "progress": t.progress, "error": t.error,
             "created_at": _iso(t.created_at), "finished_at": _iso(t.finished_at),
             "seconds": int(((t.finished_at or now) - t.started_at).total_seconds()) if t.started_at else None}
            for t, email in rows
        ],
    }


@router.post("/tasks/{task_id}/cancel")
def admin_cancel_task(task_id: int, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    owner = db.scalar(select(Task.user_id).where(Task.id == task_id))
    if owner is None or task_service.cancel_task(db, owner, task_id) is None:
        raise HTTPException(status_code=404, detail="Task not found")
    _audit(admin, f"cancelled task {task_id}")
    return {"ok": True}


@router.post("/tasks/{task_id}/retry")
def admin_retry_task(task_id: int, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    owner = db.scalar(select(Task.user_id).where(Task.id == task_id))
    if owner is None:
        raise HTTPException(status_code=404, detail="Task not found")
    try:
        task_service.retry_task(db, owner, task_id)
    except task_service.TaskLimitError as e:
        raise HTTPException(status_code=429, detail=str(e))
    _audit(admin, f"retried task {task_id}")
    return {"ok": True}


# ---------- videos ----------

@router.get("/videos")
def all_videos(
    status: str | None = Query(None, max_length=32),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
    owners = (
        select(func.count()).select_from(UserVideo).where(UserVideo.video_id == Video.id).correlate(Video).scalar_subquery()
    )
    where = [Video.status == status] if status else []
    total = db.scalar(select(func.count()).select_from(Video).where(*where)) or 0
    rows = db.execute(
        select(Video, owners.label("owners")).where(*where).order_by(Video.id.desc()).limit(limit).offset(offset)
    ).all()
    return {
        "total": total,
        "items": [
            {"id": v.id, "title": v.title, "source": v.source, "youtube_video_id": v.youtube_video_id,
             "status": v.status, "error_message": v.error_message, "duration_sec": v.duration_sec,
             "chunks": v.chunk_count, "owners": n, "created_at": _iso(v.created_at)}
            for v, n in rows
        ],
    }


@router.post("/videos/{video_id}/reprocess")
def reprocess_video(
    video_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    video = db.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")
    if video.status not in ("failed", "queued"):
        # process_video itself only works on queued/failed videos; others are running or already done
        raise HTTPException(status_code=409, detail=f"This video is '{video.status}', only failed ones can be redone")
    background_tasks.add_task(process_video, video_id)
    _audit(admin, f"reprocessed video {video_id}")
    return {"ok": True}
