# ---------------------------------------------------------------
# The generic agent loop, shared by every agent:
#   - the chat agent (orchestrator, loop.py) turns its events into UI events
#   - the worker agents (workers.py) just collect the final text
#
#   repeat (max max_steps, until deadline):
#       ask the LLM with the agent's tools
#       text            -> that is the answer, stop
#       tool calls      -> run_tool (allowlist + validation + user context), add results, ask again
#   the last step (or the first one after the deadline) has tools switched off: the model must answer.
# ---------------------------------------------------------------

import threading
import time
from collections.abc import Callable, Iterator

from app.agent.tools import ToolContext, run_tool, schemas_for
from app.core.config import settings
from app.core.telemetry import record_llm_call
from app.providers.llm import LLMError, ToolCall, get_llm

# Background LLM calls take a slot here, so they never use the whole rate limit and chat stays responsive
_background_slots = threading.BoundedSemaphore(settings.task_llm_concurrency)

# gpt-oss sometimes cites like 【3】 instead of [3]; the UI and the citation code expect [3]
_BRACKETS = str.maketrans({"【": "[", "】": "]"})


def _stream(messages: list[dict], patient: bool, meta: dict | None = None, **kwargs) -> Iterator[tuple]:
    """get_llm().stream_chat with the right policy. Chat: the provider's default retries (short waits,
    a user is watching). Background (patient): longer retries on a rate limit instead of failing, and
    at most TASK_LLM_CONCURRENCY such calls at once.
    meta says whose call this is ({"user_id", "kind", "task_id", ...}); every attempt is saved to llm_usage."""
    llm = get_llm()
    kwargs["on_call"] = lambda call: record_llm_call(meta, call)
    if not patient:
        yield from _normalise(llm.stream_chat(messages, **kwargs))
        return
    with _background_slots:
        yield from _normalise(llm.stream_chat(
            messages,
            retries=settings.task_llm_retries,
            retry_max_wait_sec=settings.task_llm_retry_max_wait_sec,
            **kwargs,
        ))


def _normalise(events: Iterator[tuple]) -> Iterator[tuple]:
    for kind, value in events:
        yield (kind, value.translate(_BRACKETS)) if kind == "text" else (kind, value)


def tool_loop(
    messages: list[dict],
    tool_names: tuple[str, ...],
    ctx: ToolContext,
    *,
    max_steps: int,
    deadline_sec: float,
    max_tokens: int | None = None,
    before_step: Callable[[], None] | None = None,
    patient: bool = False,
    meta: dict | None = None,
) -> Iterator[dict]:
    """Yields:
         {"kind": "thinking", "step": 1}
         {"kind": "text", "step": 1, "text": "..."}         a piece of the model's answer
         {"kind": "tool", "call": ToolCall}                 a tool is about to run
         {"kind": "tool_done", "call": ToolCall, "result": "..."}
    `messages` is extended in place. before_step runs before every model turn (workers use it to stop
    when the user cancels). patient: background work, retries rate limits for longer."""
    schemas = schemas_for(tool_names)
    deadline = time.monotonic() + deadline_sec

    for step in range(max_steps):
        if before_step:
            before_step()
        out_of_time = time.monotonic() >= deadline
        last_step = step == max_steps - 1 or out_of_time
        if out_of_time:
            # One more turn, without tools, to answer from what was collected so far
            messages.append({
                "role": "user",
                "content": "Time is up: no more tools. Answer now from what you already have.",
            })
        yield {"kind": "thinking", "step": step + 1}

        turn_text: list[str] = []
        calls: list[ToolCall] = []
        for kind, value in _stream(
            messages, patient, meta, tools=schemas, allow_tools=not last_step, max_tokens=max_tokens
        ):
            if kind == "text":
                turn_text.append(value)
                yield {"kind": "text", "step": step + 1, "text": value}
            else:
                calls = value

        if not calls or last_step:
            return   # the model answered in text (or ignored "no tools" on its last turn)

        # Keep the model's request in the conversation, then one "tool" message per call with its result.
        # The tool_call_id links each result to its request.
        messages.append({
            "role": "assistant",
            "content": "".join(turn_text) or None,
            "tool_calls": [
                {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": c.arguments}}
                for c in calls
            ],
        })
        for call in calls:
            yield {"kind": "tool", "call": call}
            result = run_tool(ctx, call, tool_names)
            messages.append({"role": "tool", "tool_call_id": call.id, "content": result})
            yield {"kind": "tool_done", "call": call, "result": result}


def final_text(events: Iterator[dict]) -> str:
    """Runs a tool_loop to the end and returns the text of the model's LAST turn (its answer; any text
    written in a turn that also called tools is dropped)."""
    by_step: dict[int, list[str]] = {}
    for event in events:
        if event["kind"] == "text":
            by_step.setdefault(event["step"], []).append(event["text"])
    if not by_step:
        raise LLMError("The model did not produce an answer.")
    return "".join(by_step[max(by_step)]).strip()


def llm_text(
    messages: list[dict], max_tokens: int | None = None, patient: bool = True, meta: dict | None = None
) -> str:
    """One plain LLM call (no tools). For map/reduce steps of background work, so patient by default."""
    text = "".join(
        value for kind, value in _stream(messages, patient, meta, max_tokens=max_tokens) if kind == "text"
    )
    if not text.strip():
        raise LLMError("The model returned an empty answer.")
    return text.strip()
