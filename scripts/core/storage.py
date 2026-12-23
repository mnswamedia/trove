"""Hugging Face bucket access: media, the downloads.json manifest and the all_songs.txt ledger."""

import json
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from huggingface_hub import HfApi
from huggingface_hub.errors import EntryNotFoundError

from core.logger import format_bytes, format_duration, log_event, retry

MANIFEST = "downloads.json"
LEDGER = "all_songs.txt"
BACKUP_PREFIX = "backups/"
MAX_BACKUPS = 10

AUDIO_EXTS = {"m4a", "mp3", "flac", "wav", "aac", "ogg", "opus"}
VIDEO_EXTS = {"mp4", "mkv", "webm", "mov", "m4v"}


class StorageError(RuntimeError):
    """The bucket could not be read or written. Never treat this as "the library is empty"."""


def kind_of(name: str) -> str:
    """Return "audio", "video" or "" for a file name or extension."""
    ext = name.rsplit(".", 1)[-1].lower()
    return "audio" if ext in AUDIO_EXTS else "video" if ext in VIDEO_EXTS else ""


class Bucket:
    """Thin wrapper over the official bucket API."""

    def __init__(self, bucket_id: str, token: str, api=None):
        self.bucket_id = bucket_id
        self.api = api or HfApi(token=token)

    def read(self, remote_path: str) -> bytes | None:
        """Return file contents, or None only when the bucket confirms the file does not exist."""

        def fetch():
            with tempfile.TemporaryDirectory() as tmp:
                local = Path(tmp) / "file"
                try:
                    self.api.download_bucket_files(self.bucket_id, [(remote_path, local)], raise_on_missing_files=True)
                except EntryNotFoundError:
                    return None
                return local.read_bytes()

        try:
            return retry(fetch, attempts=4, what=f"read {remote_path}")
        except Exception as err:
            raise StorageError(f"Could not read {remote_path}: {err}") from err

    def write(self, files: list[tuple[str | bytes, str]]) -> None:
        """Upload (local path or bytes, remote path) pairs. Raises StorageError if any of them fail."""
        try:
            retry(
                lambda: self.api.batch_bucket_files(self.bucket_id, add=files),
                attempts=3,
                what=f"upload {files[0][1]}",
            )
        except Exception as err:
            raise StorageError(f"Upload failed: {err}") from err

    def tree(self, prefix: str | None = None) -> list:
        try:
            entries = self.api.list_bucket_tree(self.bucket_id, prefix=prefix, recursive=True)
            return [e for e in entries if hasattr(e, "size")]
        except Exception as err:
            raise StorageError(f"Could not list the bucket: {err}") from err

    def remove(self, paths: list[str]) -> None:
        self.api.batch_bucket_files(self.bucket_id, delete=paths)


class Library:
    """The manifest and ledger. Only songs that are really in the bucket may be added."""

    def __init__(self, bucket: Bucket):
        self.bucket = bucket
        self.entries: list[dict] = []
        self.ledger: list[str] = []
        self._original: bytes | None = None
        self._backed_up = False
        self._dirty = False
        self._forgotten = 0

    def load(self) -> None:
        raw = self.bucket.read(MANIFEST)
        ledger_raw = self.bucket.read(LEDGER)
        if raw is not None:
            try:
                data = json.loads(raw)
                self.entries = data if isinstance(data, list) else data["downloads"]
            except (ValueError, KeyError, TypeError) as err:
                raise StorageError(
                    f"{MANIFEST} is not readable ({err}). Restore a copy from {BACKUP_PREFIX} or run a backfill."
                ) from err
        self._original = raw
        self.ledger = [ln.strip() for ln in (ledger_raw or b"").decode("utf-8").splitlines() if ln.strip()]
        if raw is None and self.ledger:
            raise StorageError(f"{MANIFEST} is missing but {LEDGER} has songs. Run a backfill first.")

    def forget(self, purged: list[dict]) -> None:
        """Drop songs that were deleted in the app, so they can be downloaded again.

        `at` is when a song was deleted. A newer entry with the same path is a new download and stays.
        """
        deleted = {song["path"]: song["at"] for song in purged}
        gone = [
            e for e in self.entries if (e.get("ingested_at") or 0) < deleted.get(e.get("path") or e.get("filename"), 0)
        ]
        if not gone:
            return
        self.entries = [e for e in self.entries if e not in gone]
        left = {e.get("id") for e in self.entries}
        for entry in gone:
            kind = kind_of(entry.get("path") or entry.get("filename") or "")
            lines = {f"youtube {entry.get('id')} {kind}"}
            if entry.get("id") not in left:
                lines.add(f"youtube {entry.get('id')}")
            self.ledger = [line for line in self.ledger if line not in lines]
        self._forgotten = len(gone)
        self._dirty = True

    def find(self, video_id: str, kind: str) -> dict | None:
        for entry in self.entries:
            if entry.get("id") == video_id and kind_of(entry.get("path") or entry.get("filename") or "") == kind:
                return entry
        return None

    def has(self, video_id: str, kind: str) -> bool:
        """True if this video is already saved in this format (audio and video are separate)."""
        if not video_id:
            return False
        if self.find(video_id, kind):
            return True
        known = any(e.get("id") == video_id for e in self.entries)
        for line in self.ledger:
            parts = line.split()
            if len(parts) >= 3 and parts[1] == video_id and parts[2] == kind:
                return True
            # Lines written before formats were recorded. The manifest is more precise when it knows the song.
            if len(parts) == 2 and parts[1] == video_id and not known:
                return True
        return False

    def add(self, entry: dict) -> None:
        kind = kind_of(entry["path"])

        def replaces(old: dict) -> bool:
            same_video = entry.get("id") and old.get("id") == entry["id"]
            return old.get("path") == entry["path"] or (same_video and kind_of(old.get("path") or "") == kind)

        self.entries = [e for e in self.entries if not replaces(e)]
        self.entries.insert(0, entry)
        line = f"youtube {entry.get('id')} {kind}"
        if entry.get("id") and line not in self.ledger:
            self.ledger.append(line)
        self._dirty = True

    def save(self, allow_shrink: bool = False) -> None:
        """Back up the previous manifest once per run, then publish the new one."""
        if not self._dirty:
            return
        before = len(json.loads(self._original)) - self._forgotten if self._original else 0
        if len(self.entries) < before and not allow_shrink:
            raise StorageError(f"Refusing to shrink the manifest from {before} to {len(self.entries)} songs.")
        if self._original and not self._backed_up:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
            self.bucket.write([(self._original, f"{BACKUP_PREFIX}downloads-{stamp}.json")])
            self._backed_up = True
            self._prune_backups()
        self.entries.sort(key=lambda e: e.get("ingested_at") or 0, reverse=True)
        manifest = json.dumps(self.entries, indent=1, ensure_ascii=False).encode()
        self.bucket.write([(manifest, MANIFEST), (("\n".join(self.ledger) + "\n").encode(), LEDGER)])
        self._dirty = False

    def _prune_backups(self) -> None:
        try:
            old = sorted(f.path for f in self.bucket.tree(BACKUP_PREFIX.rstrip("/")))[:-MAX_BACKUPS]
            if old:
                self.bucket.remove(old)
        except Exception as err:
            log_event("warn", "ingest:backup", error=str(err), message="Could not remove old backups")

    def rebuild(self) -> int:
        """Rebuild the manifest and ledger from the files that are really in the bucket."""
        files = {f.path: f for f in self.bucket.tree()}
        media = [p for p in files if kind_of(p) and not p.startswith(("metadata/", "covers/", "ingests/"))]
        if not media:
            raise StorageError("No media found in the bucket; keeping the current manifest.")
        try:
            self.load()
        except StorageError as err:
            log_event("warn", "ingest:backfill", error=str(err), message="Rebuilding without the old manifest")
        known = {e.get("path") or e.get("filename"): e for e in self.entries}
        self.entries, self.ledger = [], []
        for path in media:
            stem = path.rsplit(".", 1)[0]
            entry = known.get(path)
            if not entry:
                meta = {}
                if f"metadata/{stem}.json" in files:
                    try:
                        meta = json.loads(self.bucket.read(f"metadata/{stem}.json"))
                    except ValueError:
                        pass
                entry = build_entry(path, meta, files[path].size)
            entry["size_bytes"] = files[path].size
            entry["cover_path"] = f"covers/{stem}.jpg" if f"covers/{stem}.jpg" in files else ""
            self.add(entry)
        self.save(allow_shrink=True)
        return len(self.entries)


def build_entry(path: str, meta: dict, size: int, now: datetime | None = None) -> dict:
    """One manifest row. This is the shape the web app reads."""
    now = now or datetime.now(timezone.utc)
    video_id = meta.get("id") or ""
    seconds = int(meta.get("duration") or 0)
    name = path.rsplit("/", 1)[-1]
    stem = name.rsplit(".", 1)[0]
    return {
        "id": video_id,
        "filename": name,
        "path": path,
        "metadata_path": f"metadata/{stem}.json",
        "cover_path": "",
        "title": meta.get("track") or meta.get("title") or stem,
        "artist": meta.get("artist") or meta.get("creator") or meta.get("uploader") or meta.get("channel") or "",
        "album": meta.get("album") or "",
        "duration": format_duration(seconds),
        "duration_seconds": seconds,
        "size_bytes": size,
        "size_formatted": format_bytes(size),
        "format": name.rsplit(".", 1)[-1].lower(),
        "youtube_url": meta.get("webpage_url") or (f"https://www.youtube.com/watch?v={video_id}" if video_id else ""),
        "thumbnail_url": meta.get("thumbnail") or "",
        "tags": meta.get("tags") or [],
        "genre": meta.get("genre") or "",
        "loudness_lufs": meta.get("loudness_lufs"),
        "ingested_at": int(meta.get("trove_ingested_at") or now.timestamp()),
        "ingested_at_iso": meta.get("trove_ingested_at_iso") or now.strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
