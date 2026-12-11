"""Splits the transcript saved in the DB into chunks and shows them (without embedding, fast).

How to run (from the Backend folder, with the venv activated):
    python -m scripts.try_chunks <video_db_id>
Example:
    python -m scripts.try_chunks 1
"""

import sys

from app.db.models import VideoTranscript
from app.db.session import SessionLocal
from app.ingestion.chunker import chunk_segments


def fmt(sec: float) -> str:
    m, s = divmod(int(sec), 60)
    h, m = divmod(m, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def main() -> None:
    if len(sys.argv) != 2:
        print("Usage: python -m scripts.try_chunks <video_db_id>")
        sys.exit(1)

    with SessionLocal() as db:
        row = db.get(VideoTranscript, int(sys.argv[1]))
    if row is None:
        print("Is video ka transcript DB me nahi hai")
        sys.exit(2)

    chunks = chunk_segments(row.segments)
    words = [c.word_count for c in chunks]
    print(f"segments={len(row.segments)} -> chunks={len(chunks)}")
    print(f"words/chunk: min={min(words)} max={max(words)} avg={sum(words) // len(words)}")
    print("-" * 60)
    for c in chunks[:3]:
        print(f"#{c.chunk_index} [{fmt(c.start_sec)} -> {fmt(c.end_sec)}] ({c.word_count} words)")
        print(f"   {c.text[:200]}...")


if __name__ == "__main__":
    main()
