# Any service that offers an OpenAI-style `POST {base_url}/chat/completions`:
# Groq (currently), OpenAI, Ollama, OpenRouter, vLLM, LM Studio, ...
# Claude's format is different (Messages API); a separate file will be made for it when needed.

import json
import logging
import time
from collections.abc import Callable, Iterator

import httpx

from app.providers.llm.base import (
    ChatEvent, LLMError, LLMRateLimited, LLMTemporaryError, Messages, ToolCall,
)

logger = logging.getLogger(__name__)

EMPTY_ANSWER_HINT = (
    "The model returned an empty answer. Increase LLM_MAX_TOKENS or set LLM_REASONING_EFFORT=low."
)


class OpenAICompatibleLLM:
    def __init__(
        self,
        model_name: str,
        base_url: str,
        api_key: str,
        max_tokens: int,
        reasoning_effort: str | None = None,
        timeout: float = 90.0,
        retries: int = 2,
        retry_max_wait_sec: float = 10.0,
    ):
        self.model_name = model_name
        self._max_tokens = max_tokens
        self._reasoning_effort = reasoning_effort
        self._retries = retries
        self._retry_max_wait_sec = retry_max_wait_sec
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=timeout,
        )

    def _payload(self, messages: Messages, max_tokens: int | None = None) -> dict:
        payload: dict = {
            "model": self.model_name,
            "messages": messages,
            "max_tokens": max_tokens or self._max_tokens,
            "temperature": 0.2,   # keep the answer tied to the transcript, less imagination
        }
        if self._reasoning_effort:
            payload["reasoning_effort"] = self._reasoning_effort
        return payload

    @staticmethod
    def _raise_for_status(status_code: int, headers: httpx.Headers, body: str) -> None:
        """Raises a clear error if anything other than 200 comes back."""
        if status_code == 200:
            return
        if status_code == 429:
            retry = headers.get("retry-after")
            raise LLMRateLimited(
                "The AI model's rate limit was reached",
                retry_after_sec=float(retry) if retry and retry.replace(".", "").isdigit() else None,
            )
        # The provider's error message is often useful (wrong key, wrong model name)
        if status_code >= 500:
            raise LLMTemporaryError(f"LLM error {status_code}: {body[:300]}")
        raise LLMError(f"LLM error {status_code}: {body[:300]}")

    def complete(self, messages: Messages) -> str:
        try:
            resp = self._client.post("/chat/completions", json=self._payload(messages))
        except httpx.HTTPError as e:
            raise LLMError(f"Could not reach the AI model: {e}") from e

        self._raise_for_status(resp.status_code, resp.headers, resp.text)

        choice = resp.json()["choices"][0]
        text = (choice["message"].get("content") or "").strip()
        if not text:
            # If a reasoning model spends all its tokens "thinking", the content stays empty
            raise LLMError(f"{EMPTY_ANSWER_HINT} (finish_reason={choice.get('finish_reason')})")
        return text

    def stream(self, messages: Messages) -> Iterator[str]:
        """Server-Sent Events: each line is `data: {json}`, and the end is `data: [DONE]`.
        We yield only the real answer (delta.content). The model's "thinking" (reasoning) comes
        in a separate field and we ignore it, so nothing appears for the first few seconds."""
        payload = self._payload(messages)
        payload["stream"] = True

        got_text = False
        try:
            with self._client.stream("POST", "/chat/completions", json=payload) as resp:
                if resp.status_code != 200:
                    body = resp.read().decode("utf-8", errors="replace")
                    self._raise_for_status(resp.status_code, resp.headers, body)

                for line in resp.iter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    choices = json.loads(data).get("choices") or []
                    if not choices:
                        continue
                    text = (choices[0].get("delta") or {}).get("content")
                    if text:
                        got_text = True
                        yield text
        except httpx.HTTPError as e:
            raise LLMError(f"The AI model stream was interrupted: {e}") from e

        if not got_text:
            raise LLMError(EMPTY_ANSWER_HINT)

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
        """_stream_chat_once with retries. A retry happens only if nothing has been yielded yet:
        once text has reached the user, repeating the call would print the answer twice.
        on_call is told how every attempt went (tokens, time, status) for the usage records."""
        retries = self._retries if retries is None else retries
        max_wait = self._retry_max_wait_sec if retry_max_wait_sec is None else retry_max_wait_sec
        for attempt in range(retries + 1):
            yielded = False
            started = time.monotonic()
            usage: dict = {}
            try:
                for event in self._stream_chat_once(messages, tools, allow_tools, max_tokens):
                    if event[0] == "usage":   # for us only, the caller never sees it
                        usage = event[1]
                        continue
                    yielded = True
                    yield event
                self._report(on_call, "ok", started, usage)
                return
            except GeneratorExit:
                # The caller stopped reading (the user closed the tab): the provider still counted the tokens
                self._report(on_call, "aborted", started, usage)
                raise
            except LLMError as e:
                if not isinstance(e, (LLMTemporaryError, LLMRateLimited)):
                    self._report(on_call, "error", started, usage, e)
                    raise
                self._report(on_call, "rate_limited" if isinstance(e, LLMRateLimited) else "error", started, usage, e)
                wait = 2.0 ** attempt   # 1s, 2s, 4s...
                if isinstance(e, LLMRateLimited):
                    wait = e.retry_after_sec or wait
                    if wait > max_wait:
                        raise   # a long wait: better to tell the user than to hang the chat
                if yielded or attempt == retries:
                    raise
                logger.warning("LLM call failed (%s), retry %d in %.1fs", e, attempt + 1, wait)
                time.sleep(wait)

    def _report(
        self,
        on_call: Callable[[dict], None] | None,
        status: str,
        started: float,
        usage: dict,
        error: Exception | None = None,
    ) -> None:
        if on_call is None:
            return
        try:
            on_call({
                "status": status,
                "model": self.model_name,
                "prompt_tokens": usage.get("prompt_tokens") or 0,
                "completion_tokens": usage.get("completion_tokens") or 0,
                "total_tokens": usage.get("total_tokens") or 0,
                "latency_ms": int((time.monotonic() - started) * 1000),
                "error": str(error) if error else None,
            })
        except Exception:   # a broken recorder must never break the answer
            logger.debug("on_call failed", exc_info=True)

    def _stream_chat_once(
        self, messages: Messages, tools: list[dict] | None, allow_tools: bool, max_tokens: int | None = None
    ) -> Iterator[ChatEvent]:
        """One model turn with tool calling, streamed.

        In a stream, a tool call arrives in pieces: the first piece has its id and name, later pieces add
        bits of the JSON arguments. Pieces of the same call share an `index`, so we glue them by index:
            {"index": 0, "id": "call_1", "function": {"name": "search_transcripts", "arguments": ""}}
            {"index": 0, "function": {"arguments": "{\\"query\\": \\"CD"}}
            {"index": 0, "function": {"arguments": "N\\"}"}}
        Text (delta.content) is yielded right away so the UI can show it live."""
        payload = self._payload(messages, max_tokens)
        payload["stream"] = True
        payload["stream_options"] = {"include_usage": True}   # the last chunk then carries the token counts
        if tools:
            payload["tools"] = tools
            # "none" = the model must answer in text now (the agent's last step)
            payload["tool_choice"] = "auto" if allow_tools else "none"

        got_text = False
        calls: dict[int, dict[str, str]] = {}
        usage: dict = {}
        try:
            with self._client.stream("POST", "/chat/completions", json=payload) as resp:
                if resp.status_code != 200:
                    body = resp.read().decode("utf-8", errors="replace")
                    self._raise_for_status(resp.status_code, resp.headers, body)

                for line in resp.iter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    chunk = json.loads(data)
                    # OpenAI puts the counts in "usage" of the last chunk (which has no choices); Groq also
                    # sends them under "x_groq"
                    found = chunk.get("usage") or (chunk.get("x_groq") or {}).get("usage")
                    if found:
                        usage = found
                    choices = chunk.get("choices") or []
                    if not choices:
                        continue
                    delta = choices[0].get("delta") or {}

                    if delta.get("content"):
                        got_text = True
                        yield ("text", delta["content"])

                    for piece in delta.get("tool_calls") or []:
                        slot = calls.setdefault(piece.get("index", 0), {"id": "", "name": "", "arguments": ""})
                        if piece.get("id"):
                            slot["id"] = piece["id"]
                        fn = piece.get("function") or {}
                        slot["name"] += fn.get("name") or ""
                        slot["arguments"] += fn.get("arguments") or ""
        except httpx.HTTPError as e:
            raise LLMTemporaryError(f"The AI model stream was interrupted: {e}") from e

        yield ("usage", usage)   # consumed by stream_chat, before the errors below so failed calls count too
        if calls:
            yield ("tool_calls", [ToolCall(c["id"], c["name"], c["arguments"]) for _, c in sorted(calls.items())])
        elif not got_text:
            raise LLMError(EMPTY_ANSWER_HINT)
