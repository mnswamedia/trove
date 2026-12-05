"""
Standard machine-readable logging and telemetry utilities for Trove.
Format: [YYYY-MM-DD] [HH:MM:SS] [LOG_LEVEL] [service:component] {"json": "payload"}
"""

import os
import re
import time
import json
import urllib.request
import urllib.error
from datetime import datetime, timezone
from urllib.parse import urlparse, parse_qs, urlencode, urlunparse

# Cloudflare Worker Telemetry Configuration
CF_WORKER_URL = os.environ.get("CF_WORKER_URL", "").strip()
CF_WORKER_TOKEN = os.environ.get("CF_WORKER_TOKEN", "").strip().strip('"').strip("'")
JOB_ID = os.environ.get("JOB_ID", "").strip()
GITHUB_RUN_ID = os.environ.get("GITHUB_RUN_ID", "").strip()
_MISSING_TOKEN_WARNED = False


def log_event(level: str, service: str, **kwargs):
    """
    Standard machine-readable logger.
    Example: [2026-11-02] [15:00:04] [INFO] [ingest:download] {"status": "success", "song_id": "IImcBEHuDRI", ...}
    """
    now = datetime.now(timezone.utc)
    date_str = now.strftime("%Y-%m-%d")
    time_str = now.strftime("%H:%M:%S")
    level_str = level.upper()
    body_json = json.dumps(kwargs, default=str, ensure_ascii=False)
    print(f"[{date_str}] [{time_str}] [{level_str}] [{service}] {body_json}", flush=True)


def send_telemetry_event(event: str, run_id: str = "", retries: int = 1, timeout: int = 8, **kwargs):
    """Send structured lifecycle updates to Cloudflare Worker with retry resilience."""
    global _MISSING_TOKEN_WARNED
    if not CF_WORKER_URL or not (CF_WORKER_URL.startswith("http://") or CF_WORKER_URL.startswith("https://")):
        return
    if not CF_WORKER_TOKEN:
        if not _MISSING_TOKEN_WARNED:
            _MISSING_TOKEN_WARNED = True
            log_event(
                "warn",
                "ingest:telemetry",
                event=event,
                error="missing_github_secret",
                message="Telemetry disabled: GitHub repository secret CF_WORKER_TOKEN (or WORKER_TOKEN / API_KEY) is empty. Frontend Verify Key uses browser localStorage and is not shared with GitHub Actions.",
            )
        return
    target_endpoint = CF_WORKER_URL
    if not target_endpoint.endswith("/update") and not target_endpoint.endswith("/progress"):
        target_endpoint = target_endpoint.rstrip("/") + "/ingest/update"

    payload = {
        "event": event,
        "run_id": run_id or JOB_ID,
        "github_run_id": GITHUB_RUN_ID,
        **kwargs
    }
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "Trove-Runner/1.0",
        "Authorization": f"Bearer {CF_WORKER_TOKEN}",
        "X-API-Key": CF_WORKER_TOKEN,
    }

    encoded = json.dumps(payload).encode("utf-8")
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                target_endpoint,
                data=encoded,
                headers=headers,
                method="POST"
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status in (200, 201, 204):
                    title_or_desc = kwargs.get("title") or kwargs.get("phase_detail") or kwargs.get("url") or event
                    log_event("info", "ingest:telemetry", event=event, target=title_or_desc, message=f"Telemetry delivered ({event})")
                    return
        except urllib.error.HTTPError as e:
            body_detail = ""
            try:
                body_detail = e.read().decode("utf-8", errors="ignore").strip()[:200]
            except Exception:
                pass
            last_err = f"HTTP {e.code}: {body_detail or e.reason}"
            # Do not retry deterministic auth failures
            if e.code in (401, 403):
                break
            if attempt < retries:
                time.sleep(0.5)
        except Exception as e:
            last_err = str(e)
            if attempt < retries:
                time.sleep(0.5)
    log_event("warn", "ingest:telemetry", event=event, error=str(last_err), message="Telemetry skipped")


def send_progress_ping(status: str, song_id: str = "", url: str = "", title: str = "", error: str = ""):
    """Backward-compatible telemetry ping wrapper."""
    event_map = {
        "started": "run_started",
        "downloading": "item_started",
        "succeeded": "item_ended",
        "failed": "item_ended",
        "completed": "run_ended"
    }
    event = event_map.get(status, status)
    send_telemetry_event(
        event=event,
        status=status,
        song_id=song_id,
        url=url,
        title=title,
        error=error
    )


def format_bytes(bytes_val):
    """Format byte integer into human-readable string (e.g. 4.25 MB)."""
    if not bytes_val or bytes_val <= 0:
        return "0 B"
    bytes_float = float(bytes_val)
    for unit in ['B', 'KB', 'MB', 'GB', 'TB']:
        if bytes_float < 1024.0:
            return f"{bytes_float:.2f} {unit}"
        bytes_float /= 1024.0
    return f"{bytes_float:.2f} PB"


def format_duration(seconds_val):
    """Format duration in seconds into mm:ss or hh:mm:ss."""
    if not seconds_val or seconds_val <= 0:
        return "--:--"
    try:
        seconds_val = int(seconds_val)
    except (ValueError, TypeError):
        return "--:--"
    m, s = divmod(seconds_val, 60)
    h, m = divmod(m, 60)
    if h > 0:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def parse_targets(raw_text: str):
    """Extract, normalize, and deduplicate YouTube URLs (including playlists, Mixes & channels) or IDs."""
    targets = []
    tokens = re.split(r'[\r\n\t ]+', raw_text.strip())
    tracking_params = {"si", "su", "feature", "pp", "igsh", "fbclid", "gclid", "ref", "source"}

    for token in tokens:
        clean = token.strip()
        if not clean or clean.startswith("#"):
            continue

        if re.match(r"^[a-zA-Z0-9_-]{11}$", clean):
            targets.append(f"https://www.youtube.com/watch?v={clean}")
            continue

        candidate = clean
        if not candidate.startswith("http://") and not candidate.startswith("https://"):
            if "youtube.com" in candidate or "youtu.be" in candidate or "." in candidate:
                candidate = f"https://{candidate}"
            else:
                targets.append(f"https://www.youtube.com/watch?v={candidate}")
                continue

        vid_match = re.search(
            r'(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})',
            candidate,
            re.IGNORECASE,
        )
        vid = vid_match.group(1) if vid_match else ""

        try:
            parsed = urlparse(candidate)
            host = (parsed.hostname or "").lower()
            is_yt = "youtube.com" in host or host == "youtu.be" or host.endswith(".youtu.be")
            qs = parse_qs(parsed.query, keep_blank_values=False)

            if is_yt:
                yt_host = "music.youtube.com" if host.startswith("music.") else "www.youtube.com"
                raw_list = (qs.get("list") or [""])[0].strip()
                list_id = raw_list if re.match(r"^[a-zA-Z0-9_-]+$", raw_list) else ""
                if not vid and "v" in qs:
                    v_param = (qs["v"][0] or "").strip()
                    if re.match(r"^[a-zA-Z0-9_-]{11}$", v_param):
                        vid = v_param

                if list_id:
                    if list_id.upper().startswith("RD"):
                        mix_vid = vid
                        if not mix_vid:
                            seed_match = re.match(r"^(?:RDAMVM|RD)([a-zA-Z0-9_-]{11})$", list_id, re.IGNORECASE)
                            if seed_match:
                                mix_vid = seed_match.group(1)
                        if mix_vid:
                            targets.append(f"https://{yt_host}/watch?v={mix_vid}&list={list_id}")
                            continue
                        has_playnext = (qs.get("playnext") or [""])[0] == "1" or bool(
                            re.match(r"^RD(?:EM|MM|CM|QM|GM|KM)", list_id, re.IGNORECASE)
                        )
                        suffix = "&playnext=1" if has_playnext else ""
                        targets.append(f"https://{yt_host}/playlist?list={list_id}{suffix}")
                        continue
                    targets.append(f"https://{yt_host}/playlist?list={list_id}")
                    continue

                if vid:
                    if "/shorts/" in parsed.path.lower():
                        targets.append(f"https://www.youtube.com/shorts/{vid}")
                    else:
                        targets.append(f"https://www.youtube.com/watch?v={vid}")
                    continue

            filtered_qs = {
                k: v for k, v in qs.items()
                if k.lower() not in tracking_params and not k.lower().startswith("utm_")
            }
            new_query = urlencode(filtered_qs, doseq=True)
            targets.append(urlunparse((parsed.scheme or "https", parsed.netloc, parsed.path, parsed.params, new_query, "")))
        except Exception:
            targets.append(candidate)

    seen = set()
    deduped = []
    for t in targets:
        if t not in seen:
            seen.add(t)
            deduped.append(t)
    return deduped

