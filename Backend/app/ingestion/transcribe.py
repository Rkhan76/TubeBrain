# ---------------------------------------------------------------
# Speech -> text for videos the user uploaded (YouTube videos use their captions instead).
#
# How: the video's audio is cut into windows of a few minutes (Cloudinary makes each as a small mp3),
# each window goes to a Whisper API (Groq, OpenAI-compatible), and the segment times are shifted by the
# window's start so they are times in the WHOLE video. The result has the same shape as the YouTube
# transcript, so chunking/embedding work unchanged.
# ---------------------------------------------------------------

import logging
import time

import httpx

from app.core.config import settings
from app.core.telemetry import record_llm_call
from app.ingestion import media
from app.ingestion.transcript import Segment, Transcript

logger = logging.getLogger(__name__)


class TranscriptionFailed(Exception):
    pass


def _api() -> tuple[str, str]:
    base = (settings.transcribe_base_url or settings.llm_base_url).rstrip("/")
    key = settings.transcribe_api_key or settings.llm_api_key
    if not key:
        raise TranscriptionFailed("No API key for speech-to-text (set LLM_API_KEY or TRANSCRIBE_API_KEY)")
    return f"{base}/audio/transcriptions", key


def _download_audio(client: httpx.Client, url: str) -> bytes:
    # Cloudinary builds a new audio file the first time it is asked, so for a moment it may answer
    # "not ready yet" (423/404). Wait and retry.
    for attempt in range(8):
        r = client.get(url, follow_redirects=True)
        if r.status_code == 200 and r.content:
            return r.content
        if r.status_code in (404, 423, 502, 503) and attempt < 7:
            time.sleep(4)
            continue
        raise TranscriptionFailed(f"Could not get the audio from storage (HTTP {r.status_code})")
    raise TranscriptionFailed("The audio was not ready in time")


def _transcribe_window(
    client: httpx.Client, audio: bytes, offset: float, seconds: float | None = None
) -> tuple[list[Segment], str | None]:
    endpoint, key = _api()
    for attempt in range(5):
        started = time.monotonic()
        r = client.post(
            endpoint,
            headers={"Authorization": f"Bearer {key}"},
            files={"file": ("audio.mp3", audio, "audio/mpeg")},
            data={"model": settings.transcribe_model, "response_format": "verbose_json", "temperature": "0"},
        )
        # Speech-to-text is billed by audio length, so that is what the admin panel records (no user: a video
        # is processed once for everyone who added it)
        record_llm_call({"kind": "transcribe"}, {
            "status": "ok" if r.status_code == 200 else "rate_limited" if r.status_code == 429 else "error",
            "model": settings.transcribe_model,
            "audio_sec": seconds if r.status_code == 200 else 0,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "error": None if r.status_code == 200 else f"HTTP {r.status_code}",
        })
        if r.status_code == 429 and attempt < 4:
            # Rate limited: the server says how long to wait (capped, so we never hang for minutes)
            wait = min(float(r.headers.get("retry-after", 15)), 60)
            logger.warning("Whisper rate limited, waiting %ss", wait)
            time.sleep(wait)
            continue
        if r.status_code >= 500 and attempt < 4:
            time.sleep(3 * (attempt + 1))
            continue
        if r.status_code != 200:
            raise TranscriptionFailed(f"Speech-to-text failed (HTTP {r.status_code}): {r.text[:200]}")
        data = r.json()
        break

    segments: list[Segment] = []
    for s in data.get("segments") or []:
        text = (s.get("text") or "").strip()
        if not text or (s.get("no_speech_prob") or 0) > 0.9:   # silence / music: Whisper invents text there
            continue
        start = offset + float(s.get("start", 0))
        segments.append(Segment(start=start, end=max(start, offset + float(s.get("end", 0))), text=text))
    return segments, data.get("language")


def transcribe_upload(public_id: str, duration_sec: int | None) -> Transcript:
    window = settings.transcribe_window_sec
    # Without a known duration we can only try the whole audio in one go
    starts = list(range(0, duration_sec, window)) if duration_sec else [None]

    segments: list[Segment] = []
    language: str | None = None
    try:
        with httpx.Client(timeout=httpx.Timeout(180.0)) as client:
            for start in starts:
                if start is None:
                    url, offset = media.audio_url(public_id), 0.0
                else:
                    end = min(start + window, duration_sec)
                    url, offset = media.audio_url(public_id, start, end), float(start)
                seconds = (end - start) if start is not None else duration_sec
                part, lang = _transcribe_window(client, _download_audio(client, url), offset, seconds)
                segments.extend(part)
                language = language or lang
    except httpx.HTTPError as e:
        raise TranscriptionFailed(f"Network problem while transcribing: {e}") from e
    except media.StorageNotConfigured as e:
        raise TranscriptionFailed(str(e)) from e

    if not segments:
        raise TranscriptionFailed("No speech was found in this video")
    return Transcript(segments=segments, source="whisper", language=language or "unknown")
