# ---------------------------------------------------------------
# The worker agents. Each one does one kind of background task, started by the chat agent with
# start_task and run by tasks.py. Workers get a short brief (topic, videos, language), never the chat,
# and only WORKER_TOOLS (search): they cannot start more tasks.
#
#   summary  fan-out: one summary per video (cached map-reduce), plus a combined overview if several
#   diagram  summaries as input -> an agent writes Mermaid -> code validates/sanitises it (1 repair try)
#   notes    fan-out: one notes-writing agent per video, in parallel, sharing citation numbers
#            -> merged into one document with a short intro written by one more LLM call
# ---------------------------------------------------------------

import re
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import select

from app.agent import summary as summaries
from app.agent.core import final_text, llm_text, tool_loop
from app.agent.loop import citation, cited_numbers
from app.agent.prompts import DIAGRAM_PROMPT, NOTES_INTRO_PROMPT, NOTES_PROMPT, SUMMARY_COMBINE_PROMPT
from app.agent.tasks import TaskHandle
from app.agent.tools import WORKER_TOOLS, ToolContext, summary_text
from app.core.config import settings
from app.db.crud import user_video_ids
from app.db.models import Video
from app.db.session import SessionLocal
from app.retrieval.search import SearchHit, make_hit

# One job per video runs here (fan-out). Separate from the task pool and the summary-section pool.
_video_pool = ThreadPoolExecutor(max_workers=settings.task_fanout_workers, thread_name_prefix="task-video")


def run(task_type: str, user_id: int, task_input: dict, handle: TaskHandle) -> dict:
    workers = {"summary": run_summary, "diagram": run_diagram, "notes": run_notes}
    if task_type not in workers:
        raise ValueError(f"Unknown task type: {task_type}")
    return workers[task_type](user_id, task_input, handle)


def _videos(user_id: int, video_ids: list[int]) -> list[Video]:
    """Checked again here (defence in depth): the user must still have these videos, and they must be ready."""
    with SessionLocal() as db:
        videos = list(db.scalars(
            select(Video).where(
                Video.id.in_(video_ids), Video.id.in_(user_video_ids(user_id)), Video.status == "ready"
            )
        ))
    by_id = {v.id: v for v in videos}
    ordered = [by_id[i] for i in video_ids if i in by_id]   # keep the order the task was given
    if not ordered:
        raise ValueError("None of the videos for this task are available any more.")
    return ordered


def citations_for(markdown: str, hits: list[SearchHit]) -> list[dict]:
    """Same citation format as chat answers, for the [n] markers that appear in a task's markdown."""
    return [citation(n, hits[n - 1]) for n in cited_numbers(markdown, len(hits))]


def _parallel(fn, items: list, handle: TaskHandle, label: str) -> list:
    """Runs fn(item) for every item at the same time (fan-out) and returns the results in order."""
    futures = [_video_pool.submit(fn, item) for item in items]
    results = []
    for i, future in enumerate(futures, start=1):
        results.append(future.result())
        if len(items) > 1:
            handle.progress(f"{label}: {i} of {len(items)} videos done")
    return results


# ---------- summary ----------

def run_summary(user_id: int, task_input: dict, handle: TaskHandle) -> dict:
    language = task_input["language"]
    videos = _videos(user_id, task_input["video_ids"])
    built = _parallel(lambda v: summaries.get_or_build(v.id, language, handle), videos, handle, "Summarising")

    ctx = ToolContext(user_id=user_id, scope=[v.id for v in videos], language=language)
    parts = []
    for video, s in zip(videos, built):
        lines = [f"## {video.title or 'Untitled'}", "", s.overview, "", "### Sections", ""]
        for i, section in enumerate(s.sections):
            n = ctx.add_hit(
                f"summary:{video.id}:{s.language}:{i}",
                make_hit(video, -1, f"{section['title']}\n{section['points']}",
                         section["start_sec"], section["end_sec"]),
            )
            lines += [f"**{section['title']}** [{n}]", "", section["points"], ""]
        parts.append("\n".join(lines))

    markdown = "\n\n---\n\n".join(parts)
    if len(videos) > 1:
        handle.progress("Writing the combined overview")
        combined = llm_text(
            [
                {"role": "system", "content": SUMMARY_COMBINE_PROMPT.format(language=language)},
                {"role": "user", "content": "\n\n".join(
                    f'Video "{v.title or "Untitled"}":\n{s.overview}' for v, s in zip(videos, built)
                )},
            ],
            max_tokens=settings.task_llm_max_tokens, meta=handle.meta,
        )
        markdown = f"## Across all {len(videos)} videos\n\n{combined}\n\n---\n\n{markdown}"
    return {"markdown": markdown, "citations": citations_for(markdown, ctx.hits)}


# ---------- diagram ----------

_MERMAID_TYPES = (
    "flowchart", "graph", "sequenceDiagram", "mindmap", "timeline", "stateDiagram",
    "stateDiagram-v2", "classDiagram", "erDiagram", "journey",
)


def extract_mermaid(text: str) -> tuple[str, str]:
    """(code, caption) from the model's answer: the ```mermaid block, and the text after it."""
    match = re.search(r"```(?:mermaid)?\s*\n(.*?)```", text, re.DOTALL)
    code = (match.group(1) if match else text).strip()
    caption = text[match.end():].strip() if match else ""
    return code, caption[:500]


def check_mermaid(code: str) -> str:
    """Basic checks + sanitising, in code. The browser renders it with securityLevel "strict" as well.
    Returns the cleaned code; raises ValueError with the problem (fed back to the model to repair)."""
    # Interaction and config directives can run scripts or change the renderer: never allowed
    lines = [
        line for line in code.splitlines()
        if not re.match(r"\s*(click\s|%%\{|style\s.*url\()", line, re.IGNORECASE)
    ]
    code = "\n".join(lines).strip()
    if not code:
        raise ValueError("The diagram is empty.")
    first = code.split(None, 1)[0]
    if first not in _MERMAID_TYPES:
        raise ValueError(f"The diagram must start with a Mermaid type such as 'flowchart TD' (got '{first}').")
    if len(code) > 12000:
        raise ValueError("The diagram is too large. Keep it under about 40 nodes.")
    if re.search(r"<\s*script|javascript:", code, re.IGNORECASE):
        raise ValueError("The diagram contains script content.")
    for open_, close in ("[]", "()", "{}"):
        if code.count(open_) != code.count(close):
            raise ValueError(f"Unbalanced brackets {open_}{close}. Put labels with special characters in quotes.")
    return code


def run_diagram(user_id: int, task_input: dict, handle: TaskHandle) -> dict:
    language, topic = task_input["language"], task_input["topic"]
    videos = _videos(user_id, task_input["video_ids"])
    built = _parallel(lambda v: summaries.get_or_build(v.id, language, handle), videos, handle, "Reading videos")
    handle.progress("Designing the diagram")

    ctx = ToolContext(user_id=user_id, scope=[v.id for v in videos], language=language)
    messages = [
        {"role": "system", "content": DIAGRAM_PROMPT.format(language=language)},
        {
            "role": "user",
            "content": (
                f"Diagram topic: {topic or 'the overall flow of the video(s)'}\n\n"
                + "\n\n".join(summary_text(ctx, v, s) for v, s in zip(videos, built))
            ),
        },
    ]
    answer = final_text(tool_loop(
        messages, WORKER_TOOLS, ctx,
        max_steps=settings.worker_max_steps, deadline_sec=handle.seconds_left(),
        max_tokens=settings.task_llm_max_tokens, before_step=handle.check, patient=True, meta=handle.meta,
    ))
    code, caption = extract_mermaid(answer)
    try:
        code = check_mermaid(code)
    except ValueError as problem:
        # One repair attempt: show the model its own output and what is wrong with it
        handle.progress("Fixing the diagram")
        fixed = llm_text(
            messages + [
                {"role": "assistant", "content": answer},
                {"role": "user", "content": f"That diagram is not valid: {problem} "
                                            "Reply with only the corrected ```mermaid block."},
            ],
            max_tokens=settings.task_llm_max_tokens, meta=handle.meta,
        )
        code = check_mermaid(extract_mermaid(fixed)[0])   # still invalid -> ValueError -> task failed
    return {"mermaid": code, "caption": caption}


# ---------- notes ----------

def _notes_for_video(video: Video, ctx: ToolContext, task_input: dict, handle: TaskHandle) -> str:
    language, topic = task_input["language"], task_input["topic"]
    s = summaries.get_or_build(video.id, language, handle)
    messages = [
        {"role": "system", "content": NOTES_PROMPT.format(language=language)},
        {
            "role": "user",
            "content": (
                f"Write the notes for this video (id {video.id})."
                + (f" Focus on: {topic}." if topic else " Cover the whole video.")
                + "\n\n" + summary_text(ctx, video, s)
            ),
        },
    ]
    return final_text(tool_loop(
        messages, WORKER_TOOLS, ctx,
        max_steps=settings.worker_max_steps, deadline_sec=handle.seconds_left(),
        max_tokens=settings.task_llm_max_tokens, before_step=handle.check, patient=True, meta=handle.meta,
    ))


def run_notes(user_id: int, task_input: dict, handle: TaskHandle) -> dict:
    language = task_input["language"]
    videos = _videos(user_id, task_input["video_ids"])
    shared = ToolContext(user_id=user_id, scope=[v.id for v in videos], language=language)

    # Fan-out: one agent per video, in parallel. Each searches only its own video, but they share one
    # excerpt numbering, so [n] stays unique in the merged document.
    handle.progress(f"Writing notes for {len(videos)} video(s)")
    notes = _parallel(
        lambda v: _notes_for_video(v, shared.fork([v.id]), task_input, handle), videos, handle, "Writing notes"
    )

    if len(videos) == 1:
        markdown = f"## {videos[0].title or 'Untitled'}\n\n{notes[0]}"
    else:
        # Reduce: the per-video notes are kept as written (their citations stay exact); one more call
        # writes only the introduction and the common themes.
        handle.progress("Writing the introduction")
        intro = llm_text(
            [
                {"role": "system", "content": NOTES_INTRO_PROMPT.format(language=language)},
                {"role": "user", "content": "\n\n".join(
                    f'Notes for "{v.title or "Untitled"}":\n{n[:4000]}' for v, n in zip(videos, notes)
                )},
            ],
            max_tokens=settings.task_llm_max_tokens, meta=handle.meta,
        )
        markdown = intro + "\n\n---\n\n" + "\n\n---\n\n".join(
            f"## {v.title or 'Untitled'}\n\n{n}" for v, n in zip(videos, notes)
        )
    return {"markdown": markdown, "citations": citations_for(markdown, shared.hits)}
