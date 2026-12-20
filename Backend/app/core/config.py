import os

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    # The value with the same name (DATABASE_URL) from .env is loaded here
    database_url: str

    # HuggingFace model cache location (large models are downloaded here)
    hf_home: str | None = None

    # --- Embedding provider (to change the model, only edit .env) ---
    # "local" = on your own machine (sentence-transformers)
    # "openai_compatible" = any remote API that offers an OpenAI-style /embeddings endpoint
    embedding_provider: str = "local"
    embedding_model: str = "BAAI/bge-m3"
    # Vector size. It is fixed by the model (bge-m3 = 1024). If it is wrong,
    # the code will fail at startup instead of silently saving bad data.
    embedding_dim: int = 1024
    # Only for a remote provider
    embedding_base_url: str | None = None
    embedding_api_key: str | None = None

    # --- LLM (the model that writes the answer). Currently: gpt-oss-120b on Groq ---
    # "openai_compatible" = Groq, OpenAI, Ollama, OpenRouter... anything that offers /chat/completions
    llm_provider: str = "openai_compatible"
    llm_base_url: str = "https://api.groq.com/openai/v1"
    llm_model: str = "openai/gpt-oss-120b"
    llm_api_key: str | None = None
    # Max answer length. gpt-oss "thinking" tokens also count toward this, so do not set it too low
    llm_max_tokens: int = 1500
    # For gpt-oss: "low" | "medium" | "high". None = the model default
    llm_reasoning_effort: str | None = None

    # --- Auth ---
    # Secret used to sign login tokens (JWT). Required: put a long random string in .env.
    # Whoever knows it can forge a login for anyone, so never commit it.
    jwt_secret: str
    jwt_expire_minutes: int = 60 * 24 * 7   # a login lasts 7 days

    # --- Cloudinary (storage for videos the user uploads) ---
    # Optional for now. The API secret is a password: keep it in .env only, never commit it.
    cloudinary_cloud_name: str | None = None
    cloudinary_api_key: str | None = None
    cloudinary_api_secret: str | None = None

    # --- Uploaded videos ---
    max_upload_mb: int = 100                       # Cloudinary's free plan allows about 100 MB per video
    transcribe_model: str = "whisper-large-v3-turbo"
    # Speech-to-text goes to the same Groq account as the LLM unless you set these two
    transcribe_base_url: str | None = None
    transcribe_api_key: str | None = None
    transcribe_window_sec: int = 600               # audio is sent to Whisper in slices of this length

    # How many chunks to send to the LLM per question (Groq free limit: 8K tokens/min)
    rag_top_k: int = 5

    # How many of the latest chat messages (questions + answers together) go to the LLM as history.
    # Each one costs tokens, so keep this small while on the Groq free limit.
    chat_history_messages: int = 10

    # LLM call robustness. The timeout is per network read; a temporary failure (5xx, network error, a short
    # 429) is retried before any text has been shown. A 429 asking to wait longer than llm_retry_max_wait_sec
    # is not retried: the user is told to come back later instead.
    llm_timeout_sec: float = 90.0
    llm_retries: int = 2
    llm_retry_max_wait_sec: float = 20.0

    # --- Agent loop ---
    # Defaults are chosen for correct behaviour, not for the free tier. On the Groq free tier
    # (8K tokens/min) you may want AGENT_MAX_STEPS=4 and AGENT_MAX_HITS=15 in .env.
    #
    # Max model turns per question. Each turn is one LLM call, so this caps cost and stops endless loops.
    # On the last turn tools are switched off and the model must answer with what it has.
    agent_max_steps: int = 6
    # Max excerpts collected across all searches of one question (protects the context window)
    agent_max_hits: int = 25
    # Wall-clock budget for one question. Once passed, the next turn is the last one (tools off).
    agent_deadline_sec: float = 120.0
    # A single tool call taking longer than this returns an error to the model instead of hanging the chat.
    # Generous on purpose: the first search after a restart loads the embedding model.
    agent_tool_timeout_sec: float = 60.0

    # --- Background tasks (diagram / notes / summary worker agents) ---
    task_workers: int = 3                  # tasks running at the same time, for the whole server
    task_fanout_workers: int = 4           # parallel sub-jobs inside tasks (one per video, one per section)
    task_timeout_sec: float = 900.0        # a task still running after this is stopped and marked failed
    task_max_running_per_user: int = 3     # queued + running at once, per user
    task_daily_limit: int = 50             # tasks a user may start per 24 hours
    tasks_per_question: int = 3            # tasks one chat question may start
    quiz_default_questions: int = 5        # questions in a quiz when the user does not say
    quiz_max_questions: int = 10
    quiz_passage_words: int = 350          # size of the transcript passage each question is made from
    quiz_llm_max_tokens: int = 2500
    task_max_videos: int = 10              # videos in one task
    worker_max_steps: int = 6              # model turns of one worker agent
    task_llm_max_tokens: int = 6000        # notes/summaries are long; also covers gpt-oss "thinking" tokens
    # Background work has no user waiting on each word, so on a rate limit (429) it waits and retries
    # instead of failing: more retries and a longer allowed wait than chat (LLM_RETRIES / LLM_RETRY_MAX_WAIT_SEC).
    task_llm_retries: int = 6
    task_llm_retry_max_wait_sec: float = 90.0
    # Background LLM calls running at the same time, across all tasks. The provider's rate limit is shared
    # with chat, so this keeps room for chat answers (a user is waiting on those). Raise it on a paid plan.
    task_llm_concurrency: int = 2
    # Long transcripts are summarised in sections of about this many words (map), then combined (reduce)
    summary_section_words: int = 2000

    # --- Admin panel, usage and logs ---
    # Who is an admin is the `role` column of the users table (an admin can promote others in the panel).
    # This list only creates the FIRST admin: those emails become admin when they register, or at startup
    # if the database has no admin yet. Same login as everyone: there is no separate admin account.
    admin_emails: str = ""
    # Questions typed by users are private. Off: the admin sees only metadata (tools, tokens, time).
    admin_show_questions: bool = False
    # Price per 1 million tokens, only used for the cost ESTIMATE in the admin panel (0 = free tier)
    llm_price_in_per_m: float = 0.0
    llm_price_out_per_m: float = 0.0
    # Request logs, error events and agent traces older than this are deleted; token usage is kept longer
    log_retention_days: int = 30
    usage_retention_days: int = 365

    @property
    def admin_email_set(self) -> set[str]:
        return {e.strip().lower() for e in self.admin_emails.split(",") if e.strip()}

    model_config = SettingsConfigDict(env_file=".env")


settings = Settings()

# pydantic does not put .env values into os.environ, but huggingface_hub reads it
# from there. So we set it here, BEFORE the model is loaded (this file is imported
# first). setdefault: if HF_HOME is already set in the terminal, that value wins.
if settings.hf_home:
    os.environ.setdefault("HF_HOME", settings.hf_home)
