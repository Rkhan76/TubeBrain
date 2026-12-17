# ---------------------------------------------------------------
# Everything the admin panel shows is written from here: LLM token usage, API request logs, error events
# and the trace of each chat question (agent run).
#
# Rule number one: telemetry must NEVER break or slow the real work. So
#   - request logs and events go into an in-memory queue, and one background thread saves them in batches
#   - every function swallows its own errors (a full queue or a DB hiccup just drops that log line)
# ---------------------------------------------------------------

import logging
import queue
import threading
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, update

from app.core.config import settings
from app.db.models import AgentRun, ApiLog, AppEvent, LlmUsage
from app.db.session import SessionLocal

_queue: queue.Queue = queue.Queue(maxsize=5000)
_writer_started = False
_writer_lock = threading.Lock()

# Successful GETs of these are the frontend polling every second or two; logging them would bury the rest
_POLLING_PREFIXES = ("/tasks", "/videos", "/admin")
_SKIP_PATHS = ("/health",)


# ---------- the queue and its writer ----------

def _put(row) -> None:
    try:
        _queue.put_nowait(row)
    except queue.Full:
        pass   # better to lose a log line than to block a request


def flush() -> None:
    """Saves everything waiting in the queue now (the writer thread calls this; tests call it too)."""
    rows = []
    try:
        while len(rows) < 500:
            rows.append(_queue.get_nowait())
    except queue.Empty:
        pass
    if not rows:
        return
    try:
        with SessionLocal() as db:
            db.add_all(rows)
            db.commit()
    except Exception as e:   # never log through logging here: our own handler would feed this queue again
        print(f"telemetry: could not save {len(rows)} rows: {e}")


def _writer_loop() -> None:
    while True:
        time.sleep(2)
        while not _queue.empty():
            flush()


def start_writer() -> None:
    """Idempotent. Called once at server start."""
    global _writer_started
    with _writer_lock:
        if _writer_started:
            return
        _writer_started = True
    threading.Thread(target=_writer_loop, daemon=True, name="telemetry-writer").start()


# ---------- LLM usage ----------

def record_llm_call(meta: dict | None, call: dict) -> None:
    """meta: who the call is for {"user_id", "kind", "task_id", "conversation_id", "run_id"}.
    call: what the provider saw {"status", "model", "prompt_tokens", "completion_tokens", "total_tokens",
    "latency_ms", "error"}."""
    try:
        meta = meta or {}
        prompt, completion = call.get("prompt_tokens") or 0, call.get("completion_tokens") or 0
        _put(LlmUsage(
            user_id=meta.get("user_id"),
            kind=meta.get("kind", "other"),
            task_id=meta.get("task_id"),
            conversation_id=meta.get("conversation_id"),
            run_id=meta.get("run_id"),
            model=str(call.get("model") or "")[:128],
            prompt_tokens=prompt,
            completion_tokens=completion,
            total_tokens=call.get("total_tokens") or prompt + completion,
            audio_sec=call.get("audio_sec"),
            latency_ms=call.get("latency_ms") or 0,
            status=call.get("status", "ok"),
            error=(call.get("error") or None) and str(call["error"])[:500],
        ))
    except Exception:
        pass


def estimate_cost(prompt_tokens: int, completion_tokens: int) -> float:
    return (
        prompt_tokens / 1e6 * settings.llm_price_in_per_m
        + completion_tokens / 1e6 * settings.llm_price_out_per_m
    )


# ---------- requests and events ----------

def log_request(method: str, path: str, status: int, duration_ms: int, user_id: int | None) -> None:
    try:
        if method == "OPTIONS" or path in _SKIP_PATHS:
            return
        if method == "GET" and status < 400 and path.startswith(_POLLING_PREFIXES):
            return
        _put(ApiLog(method=method, path=path[:300], status=status, duration_ms=duration_ms, user_id=user_id))
    except Exception:
        pass


def log_event(level: str, source: str, message: str, detail: str | None = None, user_id: int | None = None) -> None:
    try:
        _put(AppEvent(level=level, source=source[:80], message=message[:2000], detail=detail, user_id=user_id))
    except Exception:
        pass


class DbLogHandler(logging.Handler):
    """Sends warnings and errors of our own code (loggers named app.*) to the app_events table,
    so a crashed task or a failing LLM call shows up in the admin panel, not only in the terminal."""

    def emit(self, record: logging.LogRecord) -> None:
        try:
            detail = self.format(record) if record.exc_info else None
            log_event(record.levelname.lower(), record.name, record.getMessage(), detail)
        except Exception:
            pass


def install_log_handler() -> None:
    logger = logging.getLogger("app")
    if not any(isinstance(h, DbLogHandler) for h in logger.handlers):
        handler = DbLogHandler(level=logging.WARNING)
        handler.setFormatter(logging.Formatter("%(message)s"))
        logger.addHandler(handler)
        # Without this, INFO messages of our code would be dropped before they reach any handler
        if logger.level == logging.NOTSET:
            logger.setLevel(logging.INFO)


# ---------- agent runs (one per chat question) ----------

def start_run(user_id: int, conversation_id: int | None, question: str) -> int | None:
    try:
        with SessionLocal() as db:
            run = AgentRun(
                user_id=user_id,
                conversation_id=conversation_id,
                question=question[:500] if settings.admin_show_questions else None,
                question_chars=len(question),
            )
            db.add(run)
            db.commit()
            return run.id
    except Exception:
        return None


def finish_run(run_id: int | None, outcome: str, steps: int, tools: list[dict], duration_ms: int,
               error: str | None = None) -> None:
    if run_id is None:
        return
    try:
        with SessionLocal() as db:
            db.execute(
                update(AgentRun).where(AgentRun.id == run_id)
                .values(outcome=outcome, steps=steps, tools=tools, duration_ms=duration_ms,
                        error=(error or None) and error[:500])
            )
            db.commit()
    except Exception:
        pass


# ---------- retention ----------

def cleanup_old() -> None:
    """Deletes logs and traces older than LOG_RETENTION_DAYS, token usage older than USAGE_RETENTION_DAYS."""
    now = datetime.now(timezone.utc)
    logs_before = now - timedelta(days=settings.log_retention_days)
    usage_before = now - timedelta(days=settings.usage_retention_days)
    try:
        with SessionLocal() as db:
            for model in (ApiLog, AppEvent, AgentRun):
                db.execute(delete(model).where(model.created_at < logs_before))
            db.execute(delete(LlmUsage).where(LlmUsage.created_at < usage_before))
            db.commit()
    except Exception as e:
        print(f"telemetry: cleanup failed: {e}")


def cleanup_loop() -> None:
    while True:
        cleanup_old()
        time.sleep(24 * 3600)
