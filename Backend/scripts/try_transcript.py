"""Prints a video's transcript in the terminal (without the server/DB).

How to run (from the Backend folder, with the venv activated):
    python -m scripts.try_transcript <youtube_video_id>
Example:
    python -m scripts.try_transcript dQw4w9WgXcQ
"""

import sys

from app.ingestion.transcript import NoCaptionsAvailable, get_transcript
from app.ingestion.youtube import FetchFailed


def fmt(sec: float) -> str:
    m, s = divmod(int(sec), 60)
    h, m = divmod(m, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def main() -> None:
    if len(sys.argv) != 2:
        print("Usage: python -m scripts.try_transcript <youtube_video_id>")
        sys.exit(1)

    video_id = sys.argv[1]
    try:
        t = get_transcript(video_id)
    except NoCaptionsAvailable as e:
        print(f"Captions nahi mile: {e}")
        sys.exit(2)
    except FetchFailed as e:
        print(f"YouTube se fetch fail: {e}")
        sys.exit(3)

    print(f"source={t.source} language={t.language} segments={len(t.segments)}")
    print("-" * 60)
    for seg in t.segments[:15]:
        print(f"[{fmt(seg.start)} -> {fmt(seg.end)}] {seg.text}")
    if len(t.segments) > 15:
        print(f"... aur {len(t.segments) - 15} segments")


if __name__ == "__main__":
    main()
