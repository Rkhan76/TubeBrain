# ---------------------------------------------------------------
# Cloudinary: where the videos a user uploads are stored.
#  - upload_video: file -> Cloudinary, returns the link (to play it) and the duration
#  - audio_url: a link to a slice of the video's AUDIO as a small mp3. Cloudinary converts it for us
#    (on the fly), so we need no ffmpeg on this machine.
#  - delete_video: removes the file again
# ---------------------------------------------------------------

import cloudinary
import cloudinary.uploader
import cloudinary.utils

from app.core.config import settings


class StorageNotConfigured(Exception):
    pass


def _configure() -> None:
    if not (settings.cloudinary_cloud_name and settings.cloudinary_api_key and settings.cloudinary_api_secret):
        raise StorageNotConfigured(
            "Video storage is not set up. Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and "
            "CLOUDINARY_API_SECRET to Backend/.env"
        )
    cloudinary.config(
        cloud_name=settings.cloudinary_cloud_name,
        api_key=settings.cloudinary_api_key,
        api_secret=settings.cloudinary_api_secret,
        secure=True,
    )


def is_configured() -> bool:
    return bool(
        settings.cloudinary_cloud_name and settings.cloudinary_api_key and settings.cloudinary_api_secret
    )


def upload_video(path: str, user_id: int) -> dict:
    """Uploads a local file. Returns {public_id, url, duration_sec, thumbnail_url}."""
    _configure()
    # upload_large sends big files in pieces (a single request would time out)
    result = cloudinary.uploader.upload_large(
        path,
        resource_type="video",
        folder=f"tubebrain/user_{user_id}",
        chunk_size=6_000_000,
    )
    public_id = result["public_id"]
    duration = result.get("duration")
    return {
        "public_id": public_id,
        "url": result["secure_url"],
        "duration_sec": round(duration) if duration else None,
        "thumbnail_url": cloudinary.utils.cloudinary_url(
            public_id,
            resource_type="video",
            format="jpg",
            secure=True,
            transformation=[{"start_offset": "1", "width": 400, "crop": "limit"}],
        )[0],
    }


def audio_url(public_id: str, start: float | None = None, end: float | None = None) -> str:
    """Link to the audio (mp3, small: mono-ish 48 kbps, 16 kHz) of the video, or of a slice of it."""
    _configure()
    step: dict = {"bit_rate": "48k", "audio_frequency": 16000}
    if start is not None:
        step["start_offset"] = round(start, 2)
    if end is not None:
        step["end_offset"] = round(end, 2)
    return cloudinary.utils.cloudinary_url(
        public_id, resource_type="video", format="mp3", secure=True, transformation=[step]
    )[0]


def delete_video(public_id: str) -> None:
    _configure()
    cloudinary.uploader.destroy(public_id, resource_type="video", invalidate=True)
