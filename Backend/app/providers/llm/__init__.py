# The rest of the code only calls `get_llm()`; which model it is gets decided here (and in .env).
#
#   from app.providers.llm import get_llm
#   answer = get_llm().complete([{"role": "user", "content": "..."}])

from functools import lru_cache

from app.core.config import settings
from app.providers.llm.base import LLM, LLMError, LLMRateLimited, LLMTemporaryError, Messages, ToolCall


@lru_cache
def get_llm() -> LLM:
    if settings.llm_provider == "openai_compatible":
        from app.providers.llm.openai_compatible import OpenAICompatibleLLM

        if not settings.llm_api_key:
            raise LLMError("LLM_API_KEY is not set in Backend/.env")
        return OpenAICompatibleLLM(
            settings.llm_model,
            settings.llm_base_url,
            settings.llm_api_key,
            settings.llm_max_tokens,
            settings.llm_reasoning_effort,
            timeout=settings.llm_timeout_sec,
            retries=settings.llm_retries,
            retry_max_wait_sec=settings.llm_retry_max_wait_sec,
        )

    raise LLMError(f"Unknown LLM_PROVIDER: {settings.llm_provider}")


__all__ = ["LLM", "LLMError", "LLMRateLimited", "LLMTemporaryError", "Messages", "ToolCall", "get_llm"]
