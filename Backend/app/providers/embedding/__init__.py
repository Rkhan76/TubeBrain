# The rest of the code only calls `get_embedder()`; which model it is gets decided here (and in .env).
#
#   from app.providers.embedding import get_embedder
#   embedder = get_embedder()
#   vectors = embedder.embed_documents(["text 1", "text 2"])

from functools import lru_cache

from app.core.config import settings
from app.providers.embedding.base import Embedder, EmbeddingError


@lru_cache
def get_embedder() -> Embedder:
    """The embedder is created once and reused (so the local model is not loaded again and again)."""
    provider = settings.embedding_provider

    if provider == "local":
        from app.providers.embedding.local import LocalEmbedder

        return LocalEmbedder(settings.embedding_model, settings.embedding_dim)

    if provider == "openai_compatible":
        from app.providers.embedding.openai_compatible import OpenAICompatibleEmbedder

        if not settings.embedding_base_url:
            raise EmbeddingError("EMBEDDING_BASE_URL .env me set karo")
        return OpenAICompatibleEmbedder(
            settings.embedding_model,
            settings.embedding_dim,
            settings.embedding_base_url,
            settings.embedding_api_key,
        )

    raise EmbeddingError(f"Unknown EMBEDDING_PROVIDER: {provider}")


__all__ = ["Embedder", "EmbeddingError", "get_embedder"]
