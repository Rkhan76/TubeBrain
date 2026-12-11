# ---------------------------------------------------------------
# The LLM's "contract". The rest of the code talks only to this interface, never directly
# to Groq/OpenAI. So moving from Groq to a local or paid model = changing .env.
# (The embedder follows the same pattern.)
# ---------------------------------------------------------------

from collections.abc import Iterator
from typing import Protocol

# OpenAI-style messages: [{"role": "system"|"user"|"assistant", "content": "..."}]
Messages = list[dict[str, str]]


class LLM(Protocol):
    model_name: str

    def complete(self, messages: Messages) -> str:
        """The full answer at once."""
        ...

    def stream(self, messages: Messages) -> Iterator[str]:
        """The answer in pieces, as the model writes it (to show live in the UI)."""
        ...


class LLMError(Exception):
    """The LLM call failed (wrong key, server error, empty answer, ...)."""
    pass


class LLMRateLimited(LLMError):
    """The free limit was reached (HTTP 429). Try again after a short while."""
    def __init__(self, message: str, retry_after_sec: float | None = None):
        super().__init__(message)
        self.retry_after_sec = retry_after_sec
