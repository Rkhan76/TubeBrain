from datetime import datetime

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    Computed,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB, TSVECTOR
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.core.config import settings


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    # Stored lower-cased, so "A@x.com" and "a@x.com" are the same account
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    # "user" | "admin" (see ROLES). Checked on the server for every /admin request.
    role: Mapped[str] = mapped_column(String(16), default="user", server_default="user")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"


ROLES = ("user", "admin")


class Conversation(Base):
    """One chat thread. A user can have many; "New chat" starts a new row and keeps the old one."""
    __tablename__ = "conversations"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    title: Mapped[str | None] = mapped_column(String(120))   # first question, shortened
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), index=True
    )


class Message(Base):
    """One turn half: the user's question or the assistant's answer.

    Only the plain text is stored (not the <context> chunks of that turn: those are re-retrieved
    every time). Citations are kept so an old chat can be shown again with working source links.

    FUTURE (chat as a retrieval source): user_id is stored here on purpose, so messages can later be
    searched per user without a join. When that is built, add a separate `message_embeddings` table
    (message_id, embedding, model) instead of mixing messages into `chunks`: video search and chat
    memory must stay two separate indexes."""
    __tablename__ = "messages"

    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[int] = mapped_column(
        ForeignKey("conversations.id", ondelete="CASCADE"), index=True
    )
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    role: Mapped[str] = mapped_column(String(16))        # "user" | "assistant"
    content: Mapped[str] = mapped_column(Text)
    citations: Mapped[list | None] = mapped_column(JSONB)   # assistant messages only
    # Background tasks (diagram/notes/summary) this answer started, so a reopened chat shows their cards
    task_ids: Mapped[list | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class Quiz(Base):
    """A quiz on the user's videos, played inside a chat: the agent asks one question at a time, the user
    answers in the chat, and each answer is graded against a reference answer saved here when the questions
    were made (so grading never needs a new search). The reference answers stay on the server until a
    question has been answered or skipped.
    status: active -> finished (all questions done) | stopped (the user ended it)"""
    __tablename__ = "quizzes"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    conversation_id: Mapped[int | None] = mapped_column(
        ForeignKey("conversations.id", ondelete="CASCADE"), index=True
    )
    title: Mapped[str] = mapped_column(String(200))
    language: Mapped[str] = mapped_column(String(64))
    video_ids: Mapped[list] = mapped_column(JSONB)
    # [{"q": "...", "ref": "reference answer", "video_id": 1, "start_sec": 10.0, "end_sec": 60.0,
    #   "evidence": "the transcript passage the question came from"}]
    questions: Mapped[list] = mapped_column(JSONB)
    # One entry per finished question, in order:
    # {"i": 0, "answer": "...", "verdict": "correct|partial|wrong|skipped", "score": 1.0,
    #  "feedback": "...", "missing": [...], "better": "..."}
    results: Mapped[list] = mapped_column(JSONB, default=list)
    status: Mapped[str] = mapped_column(String(16), default="active", index=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class Task(Base):
    """One background job done by a worker agent (diagram, notes, summary).

    The chat agent creates it with the start_task tool and does NOT wait for it: the worker runs in a
    thread pool, writes progress here, and the frontend polls this row until it is done.
    status: queued -> running -> done | failed | cancelled"""
    __tablename__ = "tasks"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    conversation_id: Mapped[int | None] = mapped_column(
        ForeignKey("conversations.id", ondelete="SET NULL")
    )
    type: Mapped[str] = mapped_column(String(16))              # "diagram" | "notes" | "summary"
    title: Mapped[str] = mapped_column(String(200))
    # What the worker was asked: {"topic": "...", "video_ids": [...], "language": "..."}
    input: Mapped[dict] = mapped_column(JSONB)
    # Same type + videos + topic + language = same key: a finished result is reused instead of redone
    cache_key: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(16), default="queued", index=True)
    progress: Mapped[str | None] = mapped_column(String(200))  # "Writing notes for video 2 of 3"
    # diagram: {"mermaid": "..."}; notes/summary: {"markdown": "...", "citations": [...]}
    result: Mapped[dict | None] = mapped_column(JSONB)
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    # Touched on every progress update: a "running" task whose heartbeat stops is known to be dead
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class VideoSummary(Base):
    """Cached whole-video summary (map-reduce over the transcript), one per video and language.
    Building one costs several LLM calls, so it is made once and reused by chat, diagrams and notes.
    Videos are shared between users, so this is too; access is still checked through user_videos."""
    __tablename__ = "video_summaries"

    video_id: Mapped[int] = mapped_column(ForeignKey("videos.id", ondelete="CASCADE"), primary_key=True)
    language: Mapped[str] = mapped_column(String(64), primary_key=True)
    overview: Mapped[str] = mapped_column(Text)
    # [{"title": "...", "start_sec": 0.0, "end_sec": 300.0, "points": "- ...\n- ..."}, ...]
    sections: Mapped[list] = mapped_column(JSONB)
    model: Mapped[str] = mapped_column(String(128))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class LlmUsage(Base):
    """One model call (one HTTP request to the LLM provider, so a retry is its own row).
    Written by the provider hook in agent/core.py; the admin panel sums these up."""
    __tablename__ = "llm_usage"

    id: Mapped[int] = mapped_column(primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True
    )
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    # "chat" | "task:diagram" | "task:notes" | "task:summary" | "transcribe" | "other"
    kind: Mapped[str] = mapped_column(String(24), index=True)
    task_id: Mapped[int | None]
    conversation_id: Mapped[int | None]
    run_id: Mapped[int | None] = mapped_column(index=True)
    model: Mapped[str] = mapped_column(String(128))
    prompt_tokens: Mapped[int] = mapped_column(default=0)
    completion_tokens: Mapped[int] = mapped_column(default=0)
    total_tokens: Mapped[int] = mapped_column(default=0)
    audio_sec: Mapped[float | None]                      # speech-to-text only
    latency_ms: Mapped[int] = mapped_column(default=0)
    status: Mapped[str] = mapped_column(String(16), default="ok")   # ok | rate_limited | error | aborted
    error: Mapped[str | None] = mapped_column(Text)


class ApiLog(Base):
    """One HTTP request to our API (not the noisy polling ones, see core/telemetry.py)."""
    __tablename__ = "api_logs"

    id: Mapped[int] = mapped_column(primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True
    )
    method: Mapped[str] = mapped_column(String(8))
    path: Mapped[str] = mapped_column(String(300))
    status: Mapped[int]
    duration_ms: Mapped[int]
    user_id: Mapped[int | None]


class AppEvent(Base):
    """Warnings and errors from the code (crashed requests, crashed tasks, LLM retries) and admin actions."""
    __tablename__ = "app_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True
    )
    level: Mapped[str] = mapped_column(String(8), index=True)     # info | warning | error
    source: Mapped[str] = mapped_column(String(80))               # logger name, "api" or "admin"
    message: Mapped[str] = mapped_column(Text)
    detail: Mapped[str | None] = mapped_column(Text)              # traceback
    user_id: Mapped[int | None]


class AgentRun(Base):
    """The trace of one chat question: which tools the agent used, how long it took, how it ended.
    Tokens are not stored here: they are the sum of the llm_usage rows with this run_id."""
    __tablename__ = "agent_runs"

    id: Mapped[int] = mapped_column(primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True
    )
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    conversation_id: Mapped[int | None]
    question: Mapped[str | None] = mapped_column(Text)           # only when ADMIN_SHOW_QUESTIONS is on
    question_chars: Mapped[int] = mapped_column(default=0)
    # [{"name": "search_transcripts", "ms": 840, "args": "..."}]  (args only when questions are shown)
    tools: Mapped[list | None] = mapped_column(JSONB)
    steps: Mapped[int] = mapped_column(default=0)
    # running | answered | general | not_found | gave_up | error | aborted
    outcome: Mapped[str] = mapped_column(String(16), default="running", index=True)
    error: Mapped[str | None] = mapped_column(Text)
    duration_ms: Mapped[int | None]


class UserVideo(Base):
    """Which user has added which video. Videos/chunks are shared by everyone (processed once),
    but a user only sees (and can search) the videos that have a row here for them.
    "Deleting" a video just removes this row; the video itself stays for other users."""
    __tablename__ = "user_videos"

    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    video_id: Mapped[int] = mapped_column(
        ForeignKey("videos.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class Video(Base):
    __tablename__ = "videos"

    id: Mapped[int] = mapped_column(primary_key=True)
    # Empty for uploaded videos (they have no YouTube id)
    youtube_video_id: Mapped[str | None] = mapped_column(String(32), unique=True, index=True)
    # "youtube" | "upload". An upload lives on Cloudinary; media_url plays it, content_hash (sha256 of
    # the file) lets the same file be recognised and processed only once.
    source: Mapped[str] = mapped_column(String(16), default="youtube", server_default="youtube")
    media_url: Mapped[str | None] = mapped_column(Text)
    cloudinary_public_id: Mapped[str | None]
    thumbnail_url: Mapped[str | None] = mapped_column(Text)
    content_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    title: Mapped[str | None]
    channel: Mapped[str | None]
    duration_sec: Mapped[int | None]
    # Progress counts (to show live in the frontend). Reset when a new run starts.
    segment_count: Mapped[int | None]    # segments of the transcript
    chunk_count: Mapped[int | None]      # total chunks after chunking
    embedded_count: Mapped[int | None]   # how many chunks have been embedded so far
    # queued -> transcribing -> chunking -> embedding -> ready / failed
    status: Mapped[str] = mapped_column(String(32), default="queued")
    error_message: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class Playlist(Base):
    __tablename__ = "playlists"

    id: Mapped[int] = mapped_column(primary_key=True)
    # A playlist belongs to one user (the videos inside are shared, the playlist is not)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    title: Mapped[str | None]
    source_url: Mapped[str | None]
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class PlaylistVideo(Base):
    """Many-to-many: one playlist has many videos, one video can be in many playlists."""
    __tablename__ = "playlist_videos"

    playlist_id: Mapped[int] = mapped_column(ForeignKey("playlists.id"), primary_key=True)
    video_id: Mapped[int] = mapped_column(ForeignKey("videos.id"), primary_key=True)
    position: Mapped[int]


class VideoTranscript(Base):
    """The cleaned transcript of one video. Chunking builds chunks from this."""
    __tablename__ = "video_transcripts"

    video_id: Mapped[int] = mapped_column(ForeignKey("videos.id"), primary_key=True)
    source: Mapped[str] = mapped_column(String(16))      # "manual" | "auto"
    language: Mapped[str] = mapped_column(String(32))
    # [{"start": 0.0, "end": 4.2, "text": "..."}, ...]
    segments: Mapped[list] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class Chunk(Base):
    """One piece of a transcript: the real unit of search. Citations are built from its start_sec."""
    __tablename__ = "chunks"

    id: Mapped[int] = mapped_column(primary_key=True)
    video_id: Mapped[int] = mapped_column(
        ForeignKey("videos.id", ondelete="CASCADE"), index=True
    )
    chunk_index: Mapped[int]
    text: Mapped[str] = mapped_column(Text)
    start_sec: Mapped[float]
    end_sec: Mapped[float]
    word_count: Mapped[int]
    # Vector size comes from EMBEDDING_DIM in .env. If the model changes, this column has to change
    # and the chunks must be re-embedded (old and new vectors can't be mixed).
    embedding: Mapped[list[float]] = mapped_column(Vector(settings.embedding_dim))
    embedding_model: Mapped[str] = mapped_column(String(128))
    # For keyword search: Postgres generates it from the text itself ('simple' = no English stemming,
    # which suits Hindi)
    tsv: Mapped[str | None] = mapped_column(
        TSVECTOR, Computed("to_tsvector('simple', text)", persisted=True)
    )

    __table_args__ = (
        UniqueConstraint("video_id", "chunk_index"),
        # For vector search (cosine distance)
        Index(
            "ix_chunks_embedding_hnsw",
            "embedding",
            postgresql_using="hnsw",
            postgresql_with={"m": 16, "ef_construction": 64},
            postgresql_ops={"embedding": "vector_cosine_ops"},
        ),
        # For keyword search
        Index("ix_chunks_tsv", "tsv", postgresql_using="gin"),
    )
