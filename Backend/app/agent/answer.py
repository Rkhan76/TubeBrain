# ---------------------------------------------------------------
# Plain RAG: question -> search -> chunks to the LLM -> answer + citations. The LLM is called only once
# (to save the free limit). Later an agent loop will take its place.
#
# Two forms: answer_question (full answer at once) and stream_answer (in pieces, for the UI).
#
# Citations are built in code: the LLM only writes [n], and we map n to the search hits.
# We never ask the LLM to write timestamps/links (it could get them wrong), DESIGN.md 6.5.
# ---------------------------------------------------------------

import re
from collections.abc import Iterator

from sqlalchemy.orm import Session

from app.agent.language import detect_language
from app.agent.prompts import NO_CONTEXT_ANSWER, SYSTEM_PROMPT
from app.core.config import settings
from app.db.session import SessionLocal
from app.providers.llm import get_llm
from app.retrieval.search import SearchHit, hybrid_search


def _mmss(sec: float) -> str:
    m, s = divmod(int(sec), 60)
    h, m = divmod(m, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def _clean_history(history: list[dict[str, str]]) -> list[dict[str, str]]:
    """Old turns as plain role/content. The [n] markers are removed: they pointed at the excerpts of THAT
    turn, and would be confused with the numbers of the current <context>. Long answers are cut short
    to protect the token limit."""
    return [
        {"role": m["role"], "content": re.sub(r"\s*\[[\d,\s]+\]", "", m["content"])[:1500]}
        for m in history
    ]


def _search_query(question: str, history: list[dict[str, str]]) -> str:
    """A follow-up like "give an example of that" has no meaning alone, so the search also gets the previous
    user question. Cheap (no extra LLM call); an LLM rewrite can replace it later."""
    previous = [m["content"] for m in history if m["role"] == "user"]
    return f"{previous[-1]} {question}" if previous else question


def _build_messages(
    question: str, hits: list[SearchHit], history: list[dict[str, str]]
) -> list[dict[str, str]]:
    context = "\n\n".join(
        f"[{n}] Video: {hit.video_title or hit.youtube_video_id} @ {_mmss(hit.start_sec)}\n{hit.text}"
        for n, hit in enumerate(hits, start=1)
    )
    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        *_clean_history(history),
        {
            "role": "user",
            "content": (
                f"<context>\n{context}\n</context>\n\n"
                f"Question: {question}\n\n"
                # Even if the transcript is Hindi, the answer should come in the question's language
                f"Answer language: {detect_language(question)}. "
                "Write the whole answer in this language, even if the context is in another language. "
                # Old answers in the history have no [n] marks, so the model may copy that style: remind it
                "Cite every claim with the excerpt number, like [1]."
            ),
        },
    ]


def _cited_numbers(answer: str, max_n: int) -> list[int]:
    """Sorted list of the numbers like [1], [2], [1, 3] that appear in the answer (valid ones only)."""
    numbers: set[int] = set()
    for group in re.findall(r"\[([\d,\s]+)\]", answer):
        numbers.update(int(x) for x in re.findall(r"\d+", group))
    return sorted(n for n in numbers if 1 <= n <= max_n)


def _citations(answer: str, hits: list[SearchHit]) -> list[dict]:
    numbers = _cited_numbers(answer, len(hits))
    if not numbers and answer.strip() != NO_CONTEXT_ANSWER:
        # The model forgot the [n] marks: still show the best excerpts, so the user gets timestamps
        numbers = list(range(1, min(3, len(hits)) + 1))
    return [
        {
            "n": n,
            "video_id": hits[n - 1].video_id,
            "youtube_video_id": hits[n - 1].youtube_video_id,
            "source": hits[n - 1].source,
            "media_url": hits[n - 1].media_url,
            "thumbnail_url": hits[n - 1].thumbnail_url,
            "video_title": hits[n - 1].video_title,
            "start_sec": hits[n - 1].start_sec,
            "end_sec": hits[n - 1].end_sec,
            "url": hits[n - 1].url,
            "snippet": hits[n - 1].text,
        }
        for n in numbers
    ]


def answer_question(
    db: Session,
    user_id: int,
    question: str,
    video_ids: list[int] | None = None,
    history: list[dict[str, str]] | None = None,
) -> dict:
    history = history or []
    hits = hybrid_search(db, _search_query(question, history), user_id, top_k=settings.rag_top_k, video_ids=video_ids)
    if not hits:
        # If nothing was found at all, there is no point calling the LLM (it also saves tokens)
        return {"answer": NO_CONTEXT_ANSWER, "citations": []}

    answer = get_llm().complete(_build_messages(question, hits, history))
    return {"answer": answer, "citations": _citations(answer, hits)}


def stream_answer(
    user_id: int,
    question: str,
    video_ids: list[int] | None = None,
    history: list[dict[str, str]] | None = None,
) -> Iterator[dict]:
    """Yields events:
         {"type": "status", "stage": "searching"}                  search started
         {"type": "status", "stage": "generating", "chunks": 5}    chunks found, model is thinking
         {"type": "delta", "text": "..."}        next piece of the answer
         {"type": "done", "citations": [...]}    answer complete, now the sources
    Errors (LLMError, EmbeddingError) propagate outward; the caller turns them into an event.

    Opens its own DB session and closes it right after the search: the LLM's answer
    takes a few seconds, and there is no need to hold the DB connection that long."""
    # First, send one event immediately: this starts the response headers/stream right away, and the UI
    # can see that work is in progress (search + model load can take a few seconds).
    yield {"type": "status", "stage": "searching"}

    history = history or []
    with SessionLocal() as db:
        hits = hybrid_search(
            db, _search_query(question, history), user_id, top_k=settings.rag_top_k, video_ids=video_ids
        )

    if not hits:
        yield {"type": "delta", "text": NO_CONTEXT_ANSWER}
        yield {"type": "done", "citations": []}
        return

    # The model "thinks" before answering (no tokens for a few seconds), so tell the UI
    yield {"type": "status", "stage": "generating", "chunks": len(hits)}

    parts: list[str] = []
    for piece in get_llm().stream(_build_messages(question, hits, history)):
        parts.append(piece)
        yield {"type": "delta", "text": piece}

    yield {"type": "done", "citations": _citations("".join(parts), hits)}
