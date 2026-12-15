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

    model_config = SettingsConfigDict(env_file=".env")


settings = Settings()

# pydantic does not put .env values into os.environ, but huggingface_hub reads it
# from there. So we set it here, BEFORE the model is loaded (this file is imported
# first). setdefault: if HF_HOME is already set in the terminal, that value wins.
if settings.hf_home:
    os.environ.setdefault("HF_HOME", settings.hf_home)
