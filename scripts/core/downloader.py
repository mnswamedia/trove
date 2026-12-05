"""
yt-dlp wrapper and media post-processor for Trove.
Handles quiet downloading, clean error extraction, thumbnail Golden-Ratio optimization,
and metadata provenance enrichment.
"""

import os
import re
import json
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from datetime import datetime, timezone
try:
    from core.logger import log_event, format_bytes, format_duration
except (ImportError, ModuleNotFoundError):
    try:
        from .logger import log_event, format_bytes, format_duration
    except (ImportError, ModuleNotFoundError):
        from scripts.core.logger import log_event, format_bytes, format_duration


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


def load_archive_ids(archive_file: str) -> set[str]:
    """Load already-ingested video IDs from all_songs.txt."""
    ids = set()
    if not archive_file or not os.path.exists(archive_file):
        return ids
    try:
        with open(archive_file, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                parts = line.strip().split()
                if parts:
                    ids.add(parts[-1])
    except Exception:
        pass
    return ids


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
    if any(seg in low for seg in ("/channel/", "/@", "/c/", "/user/", "/videos", "/releases", "/playlists", "/streams", "/shorts")):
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
    if re.search(r"youtube\.com/(?:@[^/?#]+|channel/[^/?#]+|c/[^/?#]+|user/[^/?#]+)/(?:shorts|streams)(?:[/?#]|$)", low):
        return []

    return [clean]


class MediaDownloader:
    """Manages yt-dlp execution and media post-processing."""

    def __init__(
        self,
        workdir: str,
        metadata_dir: str,
        covers_dir: str,
        archive_file: str,
        media_format: str = "m4a",
        player_clients: str = "android,ios,mweb,tv,web",
        proxy: str = None
    ):
        self.workdir = workdir
        self.metadata_dir = metadata_dir
        self.covers_dir = covers_dir
        self.archive_file = archive_file
        self.media_format = media_format.lower()
        self.player_clients = player_clients
        self.proxy = proxy
        self.expanded_meta = {}

        if self.media_format == "mp4":
            self.allowed_exts = {"mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "m4v", "ts"}
        else:
            self.allowed_exts = {"m4a", "mp3", "flac", "wav", "aac", "ogg", "opus", "wma", "alac", "aiff"}

    def build_base_cmd(self, proxy: str = None) -> list[str]:
        """Construct the core yt-dlp command line arguments."""
        out_template = os.path.join(self.workdir, "%(title)s.%(ext)s")
        meta_template = os.path.join(self.metadata_dir, "%(title)s.json")
        cover_template = os.path.join(self.covers_dir, "%(title)s.%(ext)s")

        cmd = [
            "yt-dlp",
            "--no-warnings",
            "--no-progress",
            "--force-ipv4",
            "--ignore-errors",
            "--yes-playlist",
            "--match-filter", "!is_live & live_status !=? 'is_upcoming' & webpage_url !~=? '/shorts/' & original_url !~=? '/shorts/'",
            "--download-archive", self.archive_file,
            "--embed-thumbnail",
            "--write-thumbnail",
            "--convert-thumbnails", "jpg",
            "--add-metadata",
            "--print-to-file",
            "%(.{title,artist,creator,channel,uploader,album,album_artist,release_date,upload_date,duration,track,track_number,genre,description,thumbnail,id,webpage_url,tags,filesize})j",
            meta_template,
            "-o", out_template,
            "-o", f"thumbnail:{cover_template}",
            "--remote-components", "ejs:github",
            "--extractor-args", f"youtube:player_client={self.player_clients}",
        ]

        if self.media_format == "mp4":
            cmd.extend(["-f", "bestvideo+bestaudio/best", "--merge-output-format", "mp4"])
        else:
            cmd.extend(["-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a", "--audio-quality", "0"])

        ffmpeg_bin = shutil.which("ffmpeg")
        if ffmpeg_bin:
            cmd.extend(["--ffmpeg-location", os.path.dirname(ffmpeg_bin)])

        active_proxy = proxy or self.proxy
        if active_proxy:
            cmd.extend(["--proxy", active_proxy])

        return cmd

    def expand_target(
        self,
        target: str,
        max_mix_items: int = 100,
        proxy: str = None,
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
                "--socket-timeout", "30",
                "--retries", "2",
                "--extractor-retries", "2",
                "--remote-components", "ejs:github",
            ]
            if apply_mix_cap and max_mix_items and max_mix_items > 0:
                cmd.extend(["--playlist-end", str(max_mix_items)])
            active_proxy = proxy or self.proxy
            if active_proxy:
                cmd.extend(["--proxy", active_proxy])
            cmd.append(flat_url)

            try:
                proc = subprocess.run(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    timeout=timeout,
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
                node_type == "playlist"
                or ie_key in ("YoutubeTab", "YoutubePlaylist")
                or "playlist?list=" in low_url
            )
            if is_sub_playlist:
                if any(bad in low_url for bad in ("/shorts", "/streams")):
                    return
                if entry_url.startswith("http") and entry_url not in visited_playlists:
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

    def download(self, target: str, proxy: str = None, retries: int = 1, timeout: int = 15) -> tuple[bool, str, str]:
        """
        Execute yt-dlp quietly. Only emits structured errors or successes.
        Returns: (success: bool, status: str, error_msg: str)
        """
        before_media = {p.name for p in self.get_pending_media(set())}
        cmd = self.build_base_cmd(proxy=proxy)
        cmd.extend([
            "--socket-timeout", str(timeout),
            "--retries", str(retries),
            "--extractor-retries", str(retries),
            target
        ])

        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
        combined = stdout + "\n" + stderr

        after_media = {p.name for p in self.get_pending_media(set())}
        newly_downloaded = len(after_media - before_media)

        if newly_downloaded > 0:
            return True, "downloaded", ""

        if "has already been recorded in the archive" in combined:
            return True, "skipped_archive", ""

        if "does not pass filter" in combined:
            return True, "skipped_filter", ""

        if proc.returncode == 0:
            return True, "downloaded", ""

        err_lines = []
        for line in combined.splitlines():
            line_clean = line.strip()
            if not line_clean:
                continue
            if line_clean.startswith("ERROR:"):
                err_lines.append(line_clean[6:].strip())
            elif any(phrase.lower() in line_clean.lower() for phrase in ["sign in to confirm", "sign in to continue", "not a bot", "bot confirmation", "private video", "video unavailable", "http error", "incompleteread"]):
                err_lines.append(line_clean)

        err_msg = "; ".join(dict.fromkeys(err_lines)) if err_lines else (stderr.strip() or stdout.strip())[:250]
        return False, "failed", err_msg

    def get_pending_media(self, uploaded_paths: set) -> list[Path]:
        """Find media files in workdir that haven't been pushed to storage yet."""
        return [
            p for p in Path(self.workdir).iterdir()
            if p.is_file() and p.suffix.lstrip(".").lower() in self.allowed_exts and str(p) not in uploaded_paths
        ]

    def optimize_covers(self):
        """Downscale cover images to the Golden Ratio (max 600px, -q:v 3, ~35-50KB) using ffmpeg."""
        candidates = list(Path(self.workdir).glob("*.*")) + list(Path(self.covers_dir).glob("*.*"))
        for img in candidates:
            if img.is_file() and img.suffix.lstrip(".").lower() in ("jpg", "jpeg", "png", "webp"):
                dest = Path(self.covers_dir) / f"{img.stem}.jpg"
                tmp_opt = Path(self.covers_dir) / f"{img.stem}_tmp_opt.jpg"
                opt_res = subprocess.run([
                    "ffmpeg", "-v", "error", "-i", str(img),
                    "-vf", "scale='min(600,iw)':'min(600,ih)':force_original_aspect_ratio=decrease",
                    "-q:v", "3", str(tmp_opt), "-y"
                ], capture_output=True)
                if opt_res.returncode == 0 and tmp_opt.exists() and tmp_opt.stat().st_size > 400:
                    if img.exists() and img != dest:
                        try:
                            os.remove(img)
                        except Exception:
                            pass
                    shutil.move(str(tmp_opt), str(dest))
                elif img != dest:
                    try:
                        shutil.move(str(img), str(dest))
                    except Exception:
                        pass

    def enrich_metadata(self, mf: Path, bucket_id: str, now_epoch: int, now_iso: str) -> tuple[dict, dict]:
        """Write rich download provenance fields into metadata JSON and return manifest entry."""
        size_bytes = mf.stat().st_size
        file_format = mf.suffix.lstrip(".").lower()
        meta_file = Path(self.metadata_dir) / f"{mf.stem}.json"
        cover_file = Path(self.covers_dir) / f"{mf.stem}.jpg"

        data = {}
        if meta_file.exists():
            try:
                with open(meta_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
            except Exception as e:
                log_event("warn", "ingest:metadata", file=meta_file.name, error=str(e), message=f"Notice reading metadata {meta_file.name}")

        data["trove_ingested_at"] = now_epoch
        data["trove_ingested_at_iso"] = now_iso
        data["trove_media_file"] = mf.name
        data["trove_cover_file"] = cover_file.name if cover_file.exists() else ""
        data["trove_media_format"] = file_format
        data["trove_media_bytes"] = size_bytes
        data["trove_media_size"] = format_bytes(size_bytes)
        data["trove_duration_formatted"] = format_duration(data.get("duration"))
        data["trove_source"] = "youtube"
        data["trove_bucket"] = bucket_id
        data["trove_version"] = "1.0"

        try:
            with open(meta_file, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2, ensure_ascii=False)
        except Exception as e:
            log_event("warn", "ingest:metadata", file=meta_file.name, error=str(e), message=f"Warning writing {meta_file.name}")

        video_id = data.get("id") or ""
        title = data.get("title") or mf.stem
        artist = data.get("artist") or data.get("creator") or data.get("uploader") or data.get("channel") or ""
        album = data.get("album") or ""
        duration_sec = int(data.get("duration") or 0)
        youtube_url = data.get("webpage_url") or (f"https://www.youtube.com/watch?v={video_id}" if video_id else "")
        thumbnail_url = data.get("thumbnail") or ""
        tags = data.get("tags") or []
        genre = data.get("genre") or ""

        manifest_entry = {
            "id": video_id,
            "filename": mf.name,
            "path": mf.name,
            "metadata_path": f"metadata/{meta_file.name}" if meta_file.exists() else "",
            "cover_path": f"covers/{cover_file.name}" if cover_file.exists() else "",
            "title": title,
            "artist": artist,
            "album": album,
            "duration": format_duration(duration_sec),
            "duration_seconds": duration_sec,
            "size_bytes": size_bytes,
            "size_formatted": format_bytes(size_bytes),
            "format": file_format,
            "youtube_url": youtube_url,
            "thumbnail_url": thumbnail_url,
            "tags": tags,
            "genre": genre,
            "ingested_at": now_epoch,
            "ingested_at_iso": now_iso
        }

        return data, manifest_entry
