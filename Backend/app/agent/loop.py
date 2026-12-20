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
import time
from collections.abc import Iterator

from app.agent import quiz as quizzes
from app.agent.core import tool_loop
from app.agent.language import detect_language
from app.agent.prompts import GENERAL_MARKER, NOT_FOUND_MARKER, orchestrator_prompt
from app.agent.tools import ORCHESTRATOR_TOOLS, ToolContext
from app.core import telemetry
from app.core.config import settings
from app.db.session import SessionLocal
from app.providers.llm import ToolCall
from app.retrieval.search import SearchHit

QUIZ_TOOLS = ("start_quiz", "grade_answer", "quiz_control")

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


def _first_messages(
    question: str, history: list[dict[str, str]], allow_general: bool, language: str, quiz_note: str = ""
) -> list[dict]:
    return [
        {"role": "system", "content": orchestrator_prompt(allow_general) + quiz_note},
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


# The model is told to write a marker when the videos do not cover a question, but sometimes it only says so in
# words ("the transcripts do not contain..."). This catches that, so the excerpts of an unrelated search
# are not shown as "sources". Looked for only at the start of the answer.
_NOT_COVERED = re.compile(
    # "the videos/transcripts/excerpts do not ..."
    r"\b(?:videos?|transcripts?|excerpts?|sources?)\s+(?:do(?:es)?\s*n[o']?t|don't|doesn't)\s+"
    r"(?:contain|mention|cover|discuss|include|explain|address|say|have|talk|speak|describe|define)"
    r"|\b(?:videos?|transcripts?|excerpts?)\s+(?:have|contain)\s+no\b"
    # "... not found / not covered / could not find ... in the videos"
    r"|\b(?:not|no|cannot|can't|couldn't)\b[^.\n]{0,40}?\b(?:find|found|covered|mentioned|discussed|available)\b"
    r"|\bnot\b[^.\n]{0,40}?\bin\s+(?:the|your|these|those|selected)\s+(?:videos?|transcripts?|excerpts?)"
    r"|nothing\s+(?:about|on|in)\b|\bno\s+(?:information|mention|relevant)"
    r"|(?:nahi|nahin|नहीं)\s+(?:hai|hain|mila|mili|mile|है|हैं|मिला)",
    re.IGNORECASE,
)


def says_not_covered(text: str) -> bool:
    """True if the start of the answer says (in words) that the videos do not cover the question."""
    return bool(_NOT_COVERED.search(text.strip()[:300]))


def answer_citations(answer: str, hits: list[SearchHit]) -> list[dict]:
    """Citations for the video part of an answer (the part before [[GENERAL]])."""
    if NOT_FOUND_MARKER in answer:
        return []   # the model said the videos don't cover it: no sources to show
    video_part = answer.split(GENERAL_MARKER, 1)[0]
    numbers = cited_numbers(video_part, len(hits))
    if not numbers and says_not_covered(video_part):
        return []   # "not in the videos", just without the marker: the excerpts found are not the answer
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
    # A quiz in progress: the model is told the current question (never its answer), so it knows what the
    # user's message is for
    with SessionLocal() as db:
        playing = quizzes.active_quiz(db, user_id, conversation_id)
        quiz_note = quizzes.active_note(playing) if playing else ""
    messages = _first_messages(question, history or [], allow_general, language, quiz_note)
    answer_parts: list[str] = []
    shown_tasks: set[int] = set()

    # The admin panel's trace of this question: tools used, steps, time, how it ended. Its token usage is the
    # sum of the llm_usage rows that carry this run_id.
    started = time.monotonic()
    run_id = telemetry.start_run(user_id, conversation_id, question)
    meta = {"user_id": user_id, "kind": "chat", "conversation_id": conversation_id, "run_id": run_id}
    ctx.meta = meta   # quiz tools make their own LLM calls: they are logged to this run too
    trace: list[dict] = []
    tool_started = 0.0
    steps = 0
    outcome, error = "error", None

    try:
        for event in tool_loop(
            messages, ORCHESTRATOR_TOOLS, ctx,
            max_steps=settings.agent_max_steps, deadline_sec=settings.agent_deadline_sec, meta=meta,
        ):
            if event["kind"] == "thinking":
                steps = event["step"]
                yield {"type": "status", "stage": "thinking", "step": event["step"]}
            elif event["kind"] == "text":
                answer_parts.append(event["text"])
                yield {"type": "delta", "text": event["text"]}
            elif event["kind"] == "tool":
                tool_started = time.monotonic()
                yield _tool_status(event["call"])
            elif event["kind"] == "tool_done":
                call = event["call"]
                trace.append({
                    "name": call.name,
                    "ms": int((time.monotonic() - tool_started) * 1000),
                    # Arguments contain the user's own words (search queries), so only with the privacy switch on
                    **({"args": call.arguments[:300]} if settings.admin_show_questions else {}),
                })
                if call.name in QUIZ_TOOLS and ctx.quiz_ids:
                    # Update the quiz bar (progress, score) right away
                    with SessionLocal() as db:
                        quiz = quizzes.get_quiz(db, user_id, ctx.quiz_ids[-1])
                        if quiz:
                            yield {"type": "quiz", "quiz": quizzes.quiz_out(quiz)}
                if call.name == "start_task":
                    # Show the new task's card right away, while the answer is still being written
                    for task in ctx.started_tasks:
                        if task["id"] not in shown_tasks:
                            shown_tasks.add(task["id"])
                            yield {"type": "task", "task": task}

        answer = "".join(answer_parts)
        if not answer.strip():
            # Only if the model kept asking for tools even on the last step
            answer = GAVE_UP_ANSWER
            outcome = "gave_up"
            yield {"type": "delta", "text": answer}
        else:
            outcome = (
                "not_found" if NOT_FOUND_MARKER in answer or (
                    GENERAL_MARKER not in answer and not cited_numbers(answer, len(ctx.hits)) and says_not_covered(answer)
                )
                else "general" if GENERAL_MARKER in answer
                else "answered"
            )

        yield {
            "type": "done",
            "citations": answer_citations(answer, ctx.hits),
            "task_ids": list(dict.fromkeys(t["id"] for t in ctx.started_tasks)),
            "quiz_ids": ctx.quiz_ids,
        }
    except GeneratorExit:
        if outcome == "error":   # still the default: the answer was not finished (tab closed, stop pressed)
            outcome = "aborted"
        raise
    except Exception as e:
        error = f"{type(e).__name__}: {e}"
        raise
    finally:
        telemetry.finish_run(run_id, outcome, steps, trace, int((time.monotonic() - started) * 1000), error)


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
    return {
        "answer": "".join(parts), "citations": done["citations"], "task_ids": done["task_ids"],
        "quiz_ids": done.get("quiz_ids", []),
    }
