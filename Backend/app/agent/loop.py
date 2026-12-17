# ---------------------------------------------------------------
# The chat agent (orchestrator). Runs the shared tool loop (core.py) with ORCHESTRATOR_TOOLS and turns
# its events into UI events. Small jobs (search, list, summaries) it does itself; big ones (diagram,
# notes, summary of whole videos) it hands to worker agents with start_task and does not wait for them.
#
# Citations are still built in code: tools number every excerpt ([1], [2], ... across all searches),
# the LLM only writes the numbers, and we map them back to the chunks (DESIGN.md 6.5).
#
# General knowledge: with allow_general, the model may add outside knowledge after the [[GENERAL]] line.
# Code keeps citations to the part before it; the UI shows the part after it in a labelled box.
# ---------------------------------------------------------------

import json
import re
from collections.abc import Iterator

from app.agent.core import tool_loop
from app.agent.language import detect_language
from app.agent.prompts import GENERAL_MARKER, NOT_FOUND_MARKER, orchestrator_prompt
from app.agent.tools import ORCHESTRATOR_TOOLS, ToolContext
from app.core.config import settings
from app.providers.llm import ToolCall
from app.retrieval.search import SearchHit

GAVE_UP_ANSWER = "Sorry, I could not finish this answer. Please try asking it in a simpler way."


def _clean_history(history: list[dict[str, str]]) -> list[dict[str, str]]:
    """Old turns as plain role/content. The [n] markers are removed: they pointed at the excerpts of THAT
    turn, and would be confused with the numbers of this turn's searches. The answer markers become plain
    words. Long answers are cut short to protect the token limit."""
    cleaned = []
    for m in history:
        text = re.sub(r"\s*\[[\d,\s]+\]", "", m["content"])
        text = text.replace(NOT_FOUND_MARKER, "").replace(GENERAL_MARKER, "\n(General knowledge, not from the videos:)\n")
        cleaned.append({"role": m["role"], "content": text.strip()[:1500]})
    return cleaned


def _first_messages(question: str, history: list[dict[str, str]], allow_general: bool, language: str) -> list[dict]:
    return [
        {"role": "system", "content": orchestrator_prompt(allow_general)},
        *_clean_history(history),
        {
            "role": "user",
            "content": (
                f"{question}\n\n"
                # Even if the transcript is Hindi, the answer should come in the question's language
                f"(Answer language: {language}. "
                "Cite every claim from the videos with its excerpt number, like [1].)"
            ),
        },
    ]


def _tool_status(call: ToolCall) -> dict:
    """A UI event that says what the agent is doing right now."""
    event = {"type": "status", "stage": "tool", "tool": call.name}
    try:
        args = json.loads(call.arguments or "{}")
    except json.JSONDecodeError:
        args = {}
    if call.name == "search_transcripts":
        event["query"] = str(args.get("query", ""))[:100]
    elif call.name == "start_task":
        event["task_type"] = str(args.get("type", ""))[:20]
    return event


def cited_numbers(text: str, max_n: int) -> list[int]:
    """Sorted list of the numbers like [1], [2], [1, 3] that appear in the text (valid ones only)."""
    numbers: set[int] = set()
    for group in re.findall(r"\[([\d,\s]+)\]", text):
        numbers.update(int(x) for x in re.findall(r"\d+", group))
    return sorted(n for n in numbers if 1 <= n <= max_n)


def citation(n: int, hit: SearchHit) -> dict:
    return {
        "n": n,
        "video_id": hit.video_id,
        "youtube_video_id": hit.youtube_video_id,
        "source": hit.source,
        "media_url": hit.media_url,
        "thumbnail_url": hit.thumbnail_url,
        "video_title": hit.video_title,
        "start_sec": hit.start_sec,
        "end_sec": hit.end_sec,
        "url": hit.url,
        "snippet": hit.text,
    }


def answer_citations(answer: str, hits: list[SearchHit]) -> list[dict]:
    """Citations for the video part of an answer (the part before [[GENERAL]])."""
    if NOT_FOUND_MARKER in answer:
        return []   # the model said the videos don't cover it: no sources to show
    video_part = answer.split(GENERAL_MARKER, 1)[0]
    numbers = cited_numbers(video_part, len(hits))
    if not numbers and hits and video_part.strip():
        # The model used the videos but forgot the [n] marks: still show the best excerpts, so the user
        # gets timestamps. (Not when the whole answer is general knowledge or "not found".)
        numbers = list(range(1, min(3, len(hits)) + 1))
    return [citation(n, hits[n - 1]) for n in numbers]


def run_agent(
    user_id: int,
    question: str,
    video_ids: list[int] | None = None,
    history: list[dict[str, str]] | None = None,
    allow_general: bool = True,
    conversation_id: int | None = None,
) -> Iterator[dict]:
    """Yields events for the UI:
         {"type": "status", "stage": "thinking", "step": 1}                     the model is deciding
         {"type": "status", "stage": "tool", "tool": "...", "query": "..."}     a tool is running
         {"type": "task", "task": {...}}                                        a background task was started
         {"type": "delta", "text": "..."}                                       next piece of the answer
         {"type": "done", "citations": [...], "task_ids": [...]}                answer complete
    Errors (LLMError, EmbeddingError) propagate; the caller turns them into an error event.

    user_id comes from the login token and is only ever put into ToolContext, never shown to the LLM."""
    language = detect_language(question)
    ctx = ToolContext(user_id=user_id, scope=video_ids or None, language=language, conversation_id=conversation_id)
    messages = _first_messages(question, history or [], allow_general, language)
    answer_parts: list[str] = []
    shown_tasks: set[int] = set()

    for event in tool_loop(
        messages, ORCHESTRATOR_TOOLS, ctx,
        max_steps=settings.agent_max_steps, deadline_sec=settings.agent_deadline_sec,
    ):
        if event["kind"] == "thinking":
            yield {"type": "status", "stage": "thinking", "step": event["step"]}
        elif event["kind"] == "text":
            answer_parts.append(event["text"])
            yield {"type": "delta", "text": event["text"]}
        elif event["kind"] == "tool":
            yield _tool_status(event["call"])
        elif event["kind"] == "tool_done" and event["call"].name == "start_task":
            # Show the new task's card right away, while the answer is still being written
            for task in ctx.started_tasks:
                if task["id"] not in shown_tasks:
                    shown_tasks.add(task["id"])
                    yield {"type": "task", "task": task}

    answer = "".join(answer_parts)
    if not answer.strip():
        # Only if the model kept asking for tools even on the last step
        answer = GAVE_UP_ANSWER
        yield {"type": "delta", "text": answer}

    yield {
        "type": "done",
        "citations": answer_citations(answer, ctx.hits),
        "task_ids": list(dict.fromkeys(t["id"] for t in ctx.started_tasks)),
    }


def answer_question(
    user_id: int,
    question: str,
    video_ids: list[int] | None = None,
    history: list[dict[str, str]] | None = None,
    allow_general: bool = True,
    conversation_id: int | None = None,
) -> dict:
    """Non-streaming version: runs the same loop and returns the whole answer at once."""
    parts: list[str] = []
    done: dict = {"citations": [], "task_ids": []}
    for event in run_agent(user_id, question, video_ids, history, allow_general, conversation_id):
        if event["type"] == "delta":
            parts.append(event["text"])
        elif event["type"] == "done":
            done = event
    return {"answer": "".join(parts), "citations": done["citations"], "task_ids": done["task_ids"]}
