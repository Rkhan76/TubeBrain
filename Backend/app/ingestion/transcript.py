# ---------------------------------------------------------------
# Purpose of this file: extract timestamped text (a transcript) from a video's captions.
# It knows nothing about HTTP or the DB, so scripts, routes and workers
# can all use it.
#
# Flow: pick language -> download subtitle file -> parse -> clean
# ---------------------------------------------------------------

import json
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path

import yt_dlp

from app.ingestion.youtube import FetchFailed

# For manual captions, these languages are checked first
PREFERRED_LANGS = ("en", "hi")

# [Music], [Applause], [संगीत] style noise tags and ♪ symbols
NOISE_RE = re.compile(r"\[[^\]]{1,30}\]|[♪♫]+")


@dataclass
class Segment:
    start: float   # seconds
    end: float     # seconds
    text: str


@dataclass
class Transcript:
    segments: list[Segment]
    source: str    # "manual" or "auto" (who made the captions)
    language: str


class NoCaptionsAvailable(Exception):
    """The video has no captions. A fallback (audio + Whisper, or file upload) is needed."""
    pass


def _pick_language(info: dict) -> tuple[str, str] | None:
    """Picks (language, 'manual'|'auto') from info. Returns None if nothing is found."""
    manual = {k: v for k, v in (info.get("subtitles") or {}).items() if k != "live_chat"}
    auto = info.get("automatic_captions") or {}

    # Manual captions are better than auto ones (written by a human)
    if manual:
        for lang in PREFERRED_LANGS:
            if lang in manual:
                return lang, "manual"
        return next(iter(manual)), "manual"

    if auto:
        # In auto_captions YouTube also lists a translation for every language (very long).
        # We want the video's ORIGINAL language, which is usually named "xx-orig".
        video_lang = info.get("language")
        candidates = [f"{video_lang}-orig", video_lang, "en-orig", "en", "hi-orig", "hi"]
        for lang in candidates:
            if lang and lang in auto:
                return lang, "auto"
        for lang in auto:
            if lang.endswith("-orig"):
                return lang, "auto"

    return None


def _parse_json3(path: Path) -> list[Segment]:
    """Converts YouTube's json3 subtitle file into a list of Segments.
    In json3, time is in milliseconds: tStartMs, dDurationMs."""
    data = json.loads(path.read_text(encoding="utf-8"))
    segments = []
    for event in data.get("events", []):
        pieces = event.get("segs")
        if not pieces:
            continue  # some events have no text at all (only window info)
        text = "".join(p.get("utf8", "") for p in pieces).replace("\n", " ").strip()
        if not text:
            continue
        start = event.get("tStartMs", 0) / 1000
        end = start + event.get("dDurationMs", 0) / 1000
        segments.append(Segment(start=start, end=end, text=text))
    return segments


def clean_segments(segments: list[Segment]) -> list[Segment]:
    """Removes noise tags, fixes extra spaces, and merges the 'rolling'
    duplicate lines of auto-captions.

    Example of a rolling duplicate:
        "hello world"
        "hello world how are"     <- previous line again, extended further
    We merge both into one segment: start from the first, end/text from the new one.
    """
    cleaned: list[Segment] = []
    for seg in segments:
        text = NOISE_RE.sub(" ", seg.text)
        text = re.sub(r"\s+", " ", text).strip()
        if not text:
            continue

        if cleaned:
            prev = cleaned[-1]
            if text == prev.text:
                prev.end = max(prev.end, seg.end)
                continue
            if text.startswith(prev.text):
                prev.text = text
                prev.end = max(prev.end, seg.end)
                continue

        cleaned.append(Segment(start=seg.start, end=max(seg.end, seg.start), text=text))
    return cleaned


def get_transcript(youtube_video_id: str) -> Transcript:
    """Fetches the transcript from a video's captions.

    Errors:
        NoCaptionsAvailable: the video has no captions (fallback needed)
        FetchFailed: error while talking to YouTube (blocked, deleted, network)
    """
    url = f"https://www.youtube.com/watch?v={youtube_video_id}"

    # Call 1: info only, to find out which languages/captions exist
    try:
        with yt_dlp.YoutubeDL({"quiet": True, "skip_download": True, "noplaylist": True}) as ydl:
            info = ydl.extract_info(url, download=False)
    except yt_dlp.utils.DownloadError as e:
        raise FetchFailed(str(e)) from e

    picked = _pick_language(info)
    if picked is None:
        raise NoCaptionsAvailable(f"Video {youtube_video_id} me captions nahi hain")
    language, source = picked

    # Call 2: download only the chosen language's subtitle file into a temp folder
    with tempfile.TemporaryDirectory() as tmp:
        opts = {
            "quiet": True,
            "skip_download": True,                 # do not download the video/audio
            "noplaylist": True,
            "writesubtitles": source == "manual",
            "writeautomaticsub": source == "auto",
            "subtitleslangs": [language],
            "subtitlesformat": "json3",
            "outtmpl": str(Path(tmp) / "%(id)s.%(ext)s"),
        }
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([url])
        except yt_dlp.utils.DownloadError as e:
            raise FetchFailed(str(e)) from e

        files = list(Path(tmp).glob("*.json3"))
        if not files:
            raise NoCaptionsAvailable(f"Video {youtube_video_id}: subtitle file nahi mili")

        segments = clean_segments(_parse_json3(files[0]))

    if not segments:
        raise NoCaptionsAvailable(f"Video {youtube_video_id}: captions khaali nikle")

    return Transcript(segments=segments, source=source, language=language)
