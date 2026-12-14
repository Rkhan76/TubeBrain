from urllib.parse import urlparse, parse_qs
import yt_dlp

ALLOWED_HOSTS = {
    "youtube.com", "www.youtube.com", "m.youtube.com",
    "music.youtube.com", "youtu.be",
}


class InvalidYouTubeURL(ValueError):
    """The user gave an invalid or non-YouTube link (the user's mistake)."""
    pass


class FetchFailed(Exception):
    """The link was valid, but no data came back from YouTube (blocked, deleted, yt-dlp error)."""
    pass


def classify_url(url: str) -> str:
    parsed = urlparse(url.strip())

    if parsed.scheme not in ("http", "https") or parsed.hostname not in ALLOWED_HOSTS:
        raise InvalidYouTubeURL("Only youtube.com and youtu.be links are allowed")

    query = parse_qs(parsed.query)

    if parsed.hostname == "youtu.be" and parsed.path.strip("/"):
        return "video"

    if parsed.path == "/playlist" and "list" in query:
        return "playlist"

    if parsed.path == "/watch" and "v" in query:
        return "video"

    raise InvalidYouTubeURL("This does not look like a YouTube video or playlist link")


def fetch_metadata(url: str) -> dict:
    kind = classify_url(url)

    opts = {
        "quiet": True,
        "skip_download": True,
        "extract_flat": "in_playlist",
        "noplaylist": kind == "video",
    }

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except yt_dlp.utils.DownloadError as e:
        raise FetchFailed(str(e)) from e

    if kind == "video":
        entries = [info]
    else:
        entries = [e for e in info.get("entries", []) if e]

    videos = [
        {
            "youtube_video_id": e.get("id"),
            "title": e.get("title"),
            "duration_sec": e.get("duration"),
            "channel": e.get("channel") or e.get("uploader"),  # fall back to uploader if there is no channel
        }
        for e in entries
    ]

    return {
        "kind": kind,                 # "video" or "playlist"
        "title": info.get("title"),   # title of the playlist or of the video
        "videos": videos,
    }
