# ---------------------------------------------------------------
# Purpose of this file: split transcript segments into search-friendly chunks.
# This is a pure function: no DB, no network. So it is easy to test on its own.
#
# Rules (DESIGN.md):
#  - Cut on a segment boundary, never in the middle of a segment
#  - ~15% overlap: the last few segments of the previous chunk appear again in the next chunk
#    (so if a thought is cut between two chunks, it is still found in both)
#  - start_sec = start of the chunk's first segment (the citation will seek here)
#
# For now size is measured in WORDS (the real tokenizer is not decided yet). ~170 words,
# which is roughly 250-350 tokens in Hindi. We will tune these numbers when the model changes.
# ---------------------------------------------------------------

from dataclasses import dataclass

TARGET_WORDS = 170
OVERLAP_WORDS = 25   # ~15% of TARGET_WORDS


@dataclass
class ChunkData:
    chunk_index: int
    text: str
    start_sec: float
    end_sec: float
    word_count: int


def _words(seg: dict) -> int:
    return len(seg["text"].split())


def _make_chunk(segments: list[dict], index: int) -> ChunkData:
    text = " ".join(s["text"] for s in segments)
    return ChunkData(
        chunk_index=index,
        text=text,
        start_sec=segments[0]["start"],
        # in auto-captions end times overlap, so take the largest end
        end_sec=max(s["end"] for s in segments),
        word_count=len(text.split()),
    )


def chunk_segments(
    segments: list[dict],
    target_words: int = TARGET_WORDS,
    overlap_words: int = OVERLAP_WORDS,
) -> list[ChunkData]:
    """segments: [{"start", "end", "text"}, ...] (like video_transcripts.segments)."""
    chunks: list[ChunkData] = []
    current: list[dict] = []
    current_words = 0
    new_segments = 0   # segments that are not in the previous chunk's overlap, i.e. truly new

    for seg in segments:
        current.append(seg)
        current_words += _words(seg)
        new_segments += 1

        if current_words < target_words:
            continue

        chunks.append(_make_chunk(current, len(chunks)))

        # Overlap: the last segments of this chunk (~overlap_words words) become the start of the next chunk
        carry: list[dict] = []
        carry_words = 0
        for s in reversed(current):
            if carry_words >= overlap_words:
                break
            carry.insert(0, s)
            carry_words += _words(s)
        if len(carry) == len(current):
            # We must move forward, otherwise the chunk would keep repeating itself
            carry = carry[1:]

        current = carry
        current_words = sum(_words(s) for s in carry)
        new_segments = 0

    # Leftover part: make a chunk only if it has something NEW (not just overlap)
    if new_segments > 0 and current:
        chunks.append(_make_chunk(current, len(chunks)))

    return chunks
