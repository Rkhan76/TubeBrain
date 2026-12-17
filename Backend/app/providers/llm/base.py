# ---------------------------------------------------------------
# The LLM's "contract". The rest of the code talks only to this interface, never directly
# to Groq/OpenAI. So moving from Groq to a local or paid model = changing .env.
# (The embedder follows the same pattern.)
# ---------------------------------------------------------------

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any, Protocol

# OpenAI-style messages. Plain turns are {"role": "system"|"user"|"assistant", "content": "..."}.
# With tool calling there are two more shapes:
#   {"role": "assistant", "content": None, "tool_calls": [...]}    the model asked to run tools
#   {"role": "tool", "tool_call_id": "...", "content": "..."}      the result of one tool
Messages = list[dict[str, Any]]


@dataclass
class ToolCall:
    """One tool the model wants to run. `arguments` is the raw JSON text the model wrote:
    it is NOT trusted, the agent validates it before running anything."""
    id: str
    name: str
    arguments: str


# What stream_chat yields, in order:
#   ("text", "piece of the answer")      zero or more times
#   ("tool_calls", [ToolCall, ...])      once at the end, only if the model asked for tools
ChatEvent = tuple[str, Any]


class LLM(Protocol):
    model_name: str

    def complete(self, messages: Messages) -> str:
        """The full answer at once."""
        ...

    def stream(self, messages: Messages) -> Iterator[str]:
        """The answer in pieces, as the model writes it (to show live in the UI)."""
        ...

    def stream_chat(
        self,
        messages: Messages,
        tools: list[dict] | None = None,
        allow_tools: bool = True,
        max_tokens: int | None = None,
        retries: int | None = None,
        retry_max_wait_sec: float | None = None,
        on_call: Callable[[dict], None] | None = None,
    ) -> Iterator[ChatEvent]:
        """One model turn with tool calling. Streams the text, then reports the tools it asked for.
        allow_tools=False forces a plain text answer (used on the agent's last step).
        max_tokens overrides the default answer length (long notes need more).
        retries / retry_max_wait_sec override the retry policy (background work can wait longer).
        on_call is called once per HTTP attempt (a retry is a new attempt) with
        {"status": "ok"|"rate_limited"|"error"|"aborted", "model", "prompt_tokens", "completion_tokens",
         "total_tokens", "latency_ms", "error"}: this is how token usage is recorded."""
        ...


class LLMError(Exception):
    """The LLM call failed (wrong key, server error, empty answer, ...)."""
    pass


class LLMTemporaryError(LLMError):
    """A failure that may pass if we try again: 5xx from the provider, or a network error."""
    pass


class LLMRateLimited(LLMError):
    """The free limit was reached (HTTP 429). Try again after a short while."""
    def __init__(self, message: str, retry_after_sec: float | None = None):
        super().__init__(message)
        self.retry_after_sec = retry_after_sec
