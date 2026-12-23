"""yt-dlp and ffmpeg wrapper: expand links, download one song, prepare its cover and metadata."""

import json
import re
import shutil
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from core.logger import log_event

DOWNLOAD_TIMEOUT = 20 * 60  # seconds for one song or video
MAX_FILE_SIZE = "2G"
MAX_NESTED = 60  # albums and playlists opened inside one channel
# YouTube will give the same answer next time, so trying again only costs time.
GONE_PHRASES = (
    "private video",
    "video unavailable",
    "this video is not available",
    "has been removed",
    "has been terminated",
    "copyright",
    "in your country",
    "members-only",
    "members only",
    "join this channel",
    "confirm your age",
    "requires payment",
)
BOT_BLOCK_PHRASES = ("sign in to confirm", "sign in to continue", "not a bot", "bot confirmation")
META_FIELDS = (
    "title,artist,creator,channel,uploader,album,album_artist,release_date,upload_date,duration,"
    "track,track_number,genre,description,thumbnail,id,webpage_url,tags,filepath"
)

TIMED_OUT = "Timed out after"
YOUTUBE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{11}$")
YOUTUBE_URL_VID_RE = re.compile(
    r"(?:youtu\.be/|youtube\.com/(?:embed/|v/|watch\?(?:.*&)?v=|shorts/|live/))([a-zA-Z0-9_-]{11})",
    re.IGNORECASE,
)
BARE_YT_CHANNEL_RE = re.compile(
    r"^(https?://(?:www\.|m\.)?youtube\.com/(?:@[^/?#]+|channel/[^/?#]+|c/[^/?#]+|user/[^/?#]+))(?:/featured)?/?(?:\?.*)?$",
    re.IGNORECASE,
)


def extract_video_id_from_str(text: str) -> str:
    """Extract an 11-char YouTube video ID from a URL or bare ID."""
    val = (text or "").strip()
    if YOUTUBE_ID_RE.match(val):
        return val
    m = YOUTUBE_URL_VID_RE.search(val)
    return m.group(1) if m else ""


def is_mix_url(url: str) -> bool:
    """Return True if the URL references an auto-generated YouTube Mix (list=RD...)."""
    try:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query)
        list_id = (qs.get("list") or [""])[0].strip()
        return list_id.upper().startswith("RD")
    except Exception:
        return bool(re.search(r"[?&]list=RD[a-zA-Z0-9_-]*", url, re.IGNORECASE))


def needs_expansion(url: str) -> bool:
    """Return True if URL may resolve to multiple tracks (playlist, Mix, channel, releases, etc.)."""
    low = (url or "").lower()
    if "list=" in low or "/playlist" in low:
        return True
    if BARE_YT_CHANNEL_RE.match(url):
        return True
    if any(
        seg in low
        for seg in ("/channel/", "/@", "/c/", "/user/", "/videos", "/releases", "/playlists", "/streams", "/shorts")
    ):
        # Single /shorts/<id> is a direct video, not a channel shorts tab
        if re.search(r"/shorts/[a-zA-Z0-9_-]{11}(?:[/?#]|$)", low):
            return False
        return True
    if "music.youtube.com/browse/" in low:
        return True
    return False


def normalize_channel_expansion_urls(url: str) -> list[str]:
    """
    For bare youtube.com channel URLs (@handle, /channel/UC..., /c/..., /user/...),
    target ONLY /videos and /releases tabs (no /shorts or /streams).
    YouTube Music artist URLs (music.youtube.com/channel/...) stay as-is.
    """
    clean = (url or "").strip()
    m = BARE_YT_CHANNEL_RE.match(clean)
    if m:
        base = re.sub(r"^http://", "https://", m.group(1), flags=re.IGNORECASE)
        base = re.sub(r"^https://m\.youtube\.com/", "https://www.youtube.com/", base, flags=re.IGNORECASE)
        return [f"{base}/videos", f"{base}/releases"]

    low = clean.lower()
    # Explicitly pasted channel /shorts or /streams tabs are excluded per policy
    if re.search(
        r"youtube\.com/(?:@[^/?#]+|channel/[^/?#]+|c/[^/?#]+|user/[^/?#]+)/(?:shorts|streams)(?:[/?#]|$)", low
    ):
        return []

    return [clean]


@dataclass
class Result:
    """Outcome of one download: "downloaded", "filtered", "unavailable" or "failed"."""

    status: str
    files: list[tuple[Path, dict]] = field(default_factory=list)
    error: str = ""

    @property
    def bot_blocked(self) -> bool:
        return is_bot_block(self.error)

    @property
    def worth_retrying(self) -> bool:
        return self.status == "failed" and not self.bot_blocked and not self.error.startswith(TIMED_OUT)


def is_bot_block(error: str) -> bool:
    low = (error or "").lower()
    return any(phrase in low for phrase in BOT_BLOCK_PHRASES)


class MediaDownloader:
    """Runs yt-dlp for one target at a time."""

    def __init__(self, workdir: str, media_format: str = "m4a", player_clients: str = "", proxy: str | None = None):
        self.media_dir = Path(workdir) / "media"
        self.covers_dir = Path(workdir) / "covers"
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.covers_dir.mkdir(parents=True, exist_ok=True)
        self.media_format = media_format
        self.player_clients = player_clients
        self.proxy = proxy
        self.expanded_meta: dict[str, dict] = {}
        self.deadline: float | None = None  # time.monotonic() value

    def time_for(self, seconds: float) -> float:
        """A timeout that does not go past the end of the run by more than a minute."""
        return seconds if self.deadline is None else max(60, min(seconds, self.deadline - time.monotonic()))

    def clean(self) -> None:
        """Remove what a song left behind, so failed downloads cannot fill the disk."""
        for folder in (self.media_dir, self.covers_dir):
            shutil.rmtree(folder, ignore_errors=True)
            folder.mkdir(parents=True, exist_ok=True)

    def build_cmd(self, target: str) -> list[str]:
        # The video ID in the name keeps songs with the same title apart.
        name = "%(title).150B [%(id)s].%(ext)s"
        cmd = [
            "yt-dlp",
            "--no-warnings",
            "--no-progress",
            "--no-quiet",
            "--force-ipv4",
            "--no-playlist",
            "--socket-timeout",
            "20",
            "--retries",
            "3",
            "--fragment-retries",
            "3",
            "--extractor-retries",
            "2",
            "--max-filesize",
            MAX_FILE_SIZE,
            "--match-filter",
            "!is_live & live_status !=? 'is_upcoming' & webpage_url !~=? '/shorts/' & original_url !~=? '/shorts/'",
            "--embed-thumbnail",
            "--write-thumbnail",
            "--convert-thumbnails",
            "jpg",
            "--add-metadata",
            "-o",
            str(self.media_dir / name),
            "-o",
            f"thumbnail:{self.covers_dir / name}",
            "--print",
            f"after_move:%(.{{{META_FIELDS}}})j",
        ]
        if self.media_format == "mp4":
            cmd += ["-f", "bestvideo+bestaudio/best", "--merge-output-format", "mp4"]
        else:
            cmd += ["-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a", "--audio-quality", "0"]
        if self.player_clients:
            cmd += ["--extractor-args", f"youtube:player_client={self.player_clients}"]
        if self.proxy:
            cmd += ["--proxy", self.proxy]
        return [*cmd, target]

    def download(self, target: str) -> Result:
        try:
            limit = self.time_for(DOWNLOAD_TIMEOUT)
            proc = subprocess.run(self.build_cmd(target), capture_output=True, text=True, timeout=limit)
        except subprocess.TimeoutExpired:
            return Result("failed", error=f"{TIMED_OUT} {round(limit / 60)} minutes")

        files = []
        for line in proc.stdout.splitlines():
            if not line.startswith("{"):
                continue
            meta = json.loads(line)
            path = Path(meta.pop("filepath", "") or "")
            if path.is_file():
                files.append((path, meta))
        if files:
            return Result("downloaded", files)
        if "does not pass filter" in proc.stdout + proc.stderr:
            return Result("filtered", error="Short, live or upcoming video")
        if "larger than max-filesize" in proc.stdout + proc.stderr:
            return Result("filtered", error=f"Larger than {MAX_FILE_SIZE}B")
        errors = [ln[6:].strip() for ln in proc.stderr.splitlines() if ln.startswith("ERROR:")]
        error = "; ".join(dict.fromkeys(errors))[:400] or f"yt-dlp exited with {proc.returncode}"
        gone = any(phrase in error.lower() for phrase in GONE_PHRASES)
        return Result("unavailable" if gone and not is_bot_block(error) else "failed", error=error)

    def make_cover(self, media: Path) -> Path | None:
        """Shrink the cover to at most 600px. Returns None when the song has no artwork."""
        source = self.covers_dir / f"{media.stem}.jpg"
        out = self.covers_dir / f"{media.stem}.small.jpg"
        proc = subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(source if source.exists() else media),
                "-an",
                "-frames:v",
                "1",
                "-vf",
                "scale='min(600,iw)':'min(600,ih)':force_original_aspect_ratio=decrease",
                "-q:v",
                "3",
                str(out),
            ],
            capture_output=True,
            timeout=60,
        )
        return out if proc.returncode == 0 and out.exists() and out.stat().st_size > 400 else None

    def measure_loudness(self, media: Path) -> float | None:
        """Integrated loudness in LUFS (EBU R128), so the app can play songs at an even volume."""
        try:
            proc = subprocess.run(
                [
                    "ffmpeg",
                    "-hide_banner",
                    "-nostats",
                    "-i",
                    str(media),
                    "-vn",
                    "-af",
                    "ebur128=framelog=verbose",
                    "-f",
                    "null",
                    "-",
                ],
                capture_output=True,
                text=True,
                timeout=300,
            )
            found = re.findall(r"I:\s+(-?[\d.]+) LUFS", proc.stderr)
            value = float(found[-1]) if found and proc.returncode == 0 else None
            return value if value is not None and value > -70 else None
        except (subprocess.TimeoutExpired, OSError, ValueError) as err:
            log_event("warn", "ingest:loudness", file=media.name, error=str(err))
            return None

    def expand_target(
        self,
        target: str,
        max_mix_items: int = 100,
        timeout: int = 120,
    ) -> tuple[bool, list[str], str]:
        """
        Expand a playlist, Mix, or channel URL into individual playable video URLs via yt-dlp --flat-playlist.
        Excludes Shorts and live/upcoming streams; caps Mix playlists (list=RD...) to max_mix_items.
        Returns: (success: bool, expanded_urls: list[str], error_msg: str)
        """
        if re.search(r"youtube\.com/shorts/[a-zA-Z0-9_-]{11}(?:[/?#]|$)", target, re.IGNORECASE):
            return True, [], ""

        if not needs_expansion(target):
            return True, [target], ""

        expansion_urls = normalize_channel_expansion_urls(target)
        if not expansion_urls:
            return True, [], ""

        discovered_urls = []
        seen_keys = set()
        visited_playlists = set()
        last_fatal_error = ""
        any_json_parsed = False

        def run_flat_json(flat_url: str, apply_mix_cap: bool) -> tuple[dict | None, str]:
            cmd = [
                "yt-dlp",
                "--no-warnings",
                "--ignore-errors",
                "--yes-playlist",
                "--flat-playlist",
                "--dump-single-json",
                "--force-ipv4",
                "--socket-timeout",
                "30",
                "--retries",
                "2",
                "--extractor-retries",
                "2",
            ]
            if apply_mix_cap and max_mix_items and max_mix_items > 0:
                cmd.extend(["--playlist-end", str(max_mix_items)])
            active_proxy = self.proxy
            if active_proxy:
                cmd.extend(["--proxy", active_proxy])
            cmd.append(flat_url)

            try:
                proc = subprocess.run(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    timeout=self.time_for(timeout),
                )
            except subprocess.TimeoutExpired:
                return None, f"Timed out expanding playlist/channel: {flat_url}"

            stdout = (proc.stdout or "").strip()
            stderr = (proc.stderr or "").strip()

            if stdout:
                # yt-dlp with --ignore-errors may print extra JSON objects/lines; pick last valid JSON object
                for line in reversed(stdout.splitlines()):
                    line = line.strip()
                    if line.startswith("{"):
                        try:
                            return json.loads(line), stderr
                        except Exception:
                            pass
                try:
                    return json.loads(stdout), stderr
                except Exception:
                    pass

            return None, stderr or f"yt-dlp exited with status {proc.returncode}"

        def collect_entries(node: dict, depth: int = 0):
            if not isinstance(node, dict) or depth > 3:
                return

            entries = node.get("entries")
            if isinstance(entries, list):
                for child in entries:
                    collect_entries(child, depth + 1)
                return

            entry_url = str(node.get("webpage_url") or node.get("url") or "").strip()
            ie_key = str(node.get("ie_key") or "")
            node_type = str(node.get("_type") or "").lower()
            low_url = entry_url.lower()

            # Nested playlist / release album / artist shelf
            is_sub_playlist = (
                node_type == "playlist" or ie_key in ("YoutubeTab", "YoutubePlaylist") or "playlist?list=" in low_url
            )
            if is_sub_playlist:
                if any(bad in low_url for bad in ("/shorts", "/streams")):
                    return
                room = len(visited_playlists) < MAX_NESTED and self.time_for(120) > 60
                if room and entry_url.startswith("http") and entry_url not in visited_playlists:
                    visited_playlists.add(entry_url)
                    sub_data, _ = run_flat_json(entry_url, apply_mix_cap=is_mix_url(entry_url))
                    if sub_data:
                        collect_entries(sub_data, depth + 1)
                return

            # Exclude Shorts and livestreams/upcoming premieres
            if "/shorts/" in low_url:
                return
            live_status = str(node.get("live_status") or "").lower()
            if live_status in ("is_live", "is_upcoming") or node.get("is_live") is True:
                return

            vid = str(node.get("id") or "").strip()
            if not YOUTUBE_ID_RE.match(vid):
                vid = extract_video_id_from_str(entry_url)

            if vid:
                canonical = f"https://www.youtube.com/watch?v={vid}"
                dedup_key = vid
            elif entry_url.startswith("http"):
                canonical = entry_url
                dedup_key = entry_url
            else:
                return

            if dedup_key not in seen_keys:
                seen_keys.add(dedup_key)
                discovered_urls.append(canonical)
                title = str(node.get("title") or "").strip()
                dur = 0
                try:
                    dur = int(node.get("duration") or 0)
                except (TypeError, ValueError):
                    dur = 0
                self.expanded_meta[dedup_key] = {
                    "id": vid,
                    "title": title,
                    "duration_seconds": dur,
                }

        is_multi_tab = len(expansion_urls) > 1
        for exp_url in expansion_urls:
            if exp_url in visited_playlists:
                continue
            visited_playlists.add(exp_url)
            data, err_out = run_flat_json(exp_url, apply_mix_cap=is_mix_url(exp_url))
            if data is not None:
                any_json_parsed = True
                collect_entries(data, depth=0)
            else:
                # A channel may legitimately not have a /releases tab; only flag bot blocks or primary failures
                low_err = (err_out or "").lower()
                is_missing_tab = is_multi_tab and any(
                    phrase in low_err for phrase in ("does not have a", "this channel does not exist", "http error 404")
                )
                if not is_missing_tab and err_out:
                    last_fatal_error = err_out

        if discovered_urls:
            return True, discovered_urls, ""
        if any_json_parsed:
            return True, [], ""
        return False, [], last_fatal_error[:250] if last_fatal_error else "No items extracted"
