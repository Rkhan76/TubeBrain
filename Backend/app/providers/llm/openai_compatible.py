# Any service that offers an OpenAI-style `POST {base_url}/chat/completions`:
# Groq (currently), OpenAI, Ollama, OpenRouter, vLLM, LM Studio, ...
# Claude's format is different (Messages API); a separate file will be made for it when needed.

import json
from collections.abc import Iterator

import httpx

from app.providers.llm.base import LLMError, LLMRateLimited, Messages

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
    ):
        self.model_name = model_name
        self._max_tokens = max_tokens
        self._reasoning_effort = reasoning_effort
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=timeout,
        )

    def _payload(self, messages: Messages) -> dict:
        payload: dict = {
            "model": self.model_name,
            "messages": messages,
            "max_tokens": self._max_tokens,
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
