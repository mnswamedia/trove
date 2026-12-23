"""
Standard machine-readable logging and telemetry utilities for Trove.
Format: [YYYY-MM-DD] [HH:MM:SS] [LOG_LEVEL] [service:component] {"json": "payload"}
"""

import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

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


class RunClosed(BaseException):
    """The Worker says this run is over: it was stopped in the app, ran out of time, or another job has it.

    A BaseException, so retry loops do not swallow it.
    """


_closed = False


def send_telemetry_event(event: str, run_id: str = "", retries: int = 1, timeout: int = 8, **kwargs):
    """Report progress to the Worker. A lost report is not a problem, but a closed run ends the job."""
    global _MISSING_TOKEN_WARNED, _closed
    if _closed:
        return
    if not CF_WORKER_URL or not (CF_WORKER_URL.startswith("http://") or CF_WORKER_URL.startswith("https://")):
        return
    if not CF_WORKER_TOKEN:
        if not _MISSING_TOKEN_WARNED:
            _MISSING_TOKEN_WARNED = True
            log_event("warn", "ingest:telemetry", message="No callback token, so progress is not reported to the app")
        return
    target_endpoint = CF_WORKER_URL
    if not target_endpoint.endswith("/update") and not target_endpoint.endswith("/progress"):
        target_endpoint = target_endpoint.rstrip("/") + "/ingest/update"

    payload = {"event": event, "run_id": run_id or JOB_ID, "github_run_id": GITHUB_RUN_ID, **kwargs}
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
            req = urllib.request.Request(target_endpoint, data=encoded, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status in (200, 201, 204):
                    return
        except urllib.error.HTTPError as e:
            body_detail = ""
            try:
                body_detail = e.read().decode("utf-8", errors="ignore").strip()[:200]
            except Exception:
                pass
            last_err = f"HTTP {e.code}: {body_detail or e.reason}"
            if e.code == 401:
                _closed = True
                raise RunClosed("The run was stopped") from e
            if e.code < 500:
                break
            if attempt < retries:
                time.sleep(0.5 * 2**attempt)
        except Exception as e:
            last_err = str(e)
            if attempt < retries:
                time.sleep(0.5 * 2**attempt)
    log_event("warn", "ingest:telemetry", event=event, error=str(last_err), message="Telemetry skipped")


def fetch_hf_token() -> tuple[str, list[dict]]:
    """Ask the Worker for the Hugging Face token and the songs deleted in the app. It answers once per run."""
    if not (CF_WORKER_URL and CF_WORKER_TOKEN and JOB_ID):
        return "", []
    url = re.sub(r"/ingest/update$", "", CF_WORKER_URL.rstrip("/")) + "/ingest/token"
    request = urllib.request.Request(
        url,
        data=json.dumps({"run_id": JOB_ID}).encode(),
        headers={
            "Content-Type": "application/json",
            "User-Agent": "Trove-Runner/1.0",
            "Authorization": f"Bearer {CF_WORKER_TOKEN}",
        },
    )

    def ask():
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)
        except urllib.error.HTTPError as err:
            if err.code in (401, 403):
                raise RunClosed("The run was stopped, or another job already has it") from err
            raise

    answer = retry(ask, what="token")
    token = answer["hf_token"].strip()
    print(f"::add-mask::{token}", flush=True)  # run logs are public
    return token, answer.get("purged") or []


def retry(fn, attempts: int = 3, what: str = "request", base_delay: float = 2.0):
    """Call fn, waiting 2s, 4s, 8s... between failures. Re-raises the last error."""
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except Exception as err:
            if attempt == attempts:
                raise
            log_event("warn", "ingest:retry", what=what, attempt=attempt, error=str(err)[:200])
            time.sleep(base_delay * 2 ** (attempt - 1))


def format_bytes(bytes_val):
    """Format byte integer into human-readable string (e.g. 4.25 MB)."""
    if not bytes_val or bytes_val <= 0:
        return "0 B"
    bytes_float = float(bytes_val)
    for unit in ["B", "KB", "MB", "GB", "TB"]:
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
    tokens = re.split(r"[\r\n\t ]+", raw_text.strip())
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
            r"(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})",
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
                k: v for k, v in qs.items() if k.lower() not in tracking_params and not k.lower().startswith("utm_")
            }
            new_query = urlencode(filtered_qs, doseq=True)
            targets.append(
                urlunparse((parsed.scheme or "https", parsed.netloc, parsed.path, parsed.params, new_query, ""))
            )
        except Exception:
            targets.append(candidate)

    seen = set()
    deduped = []
    for t in targets:
        if t not in seen:
            seen.add(t)
            deduped.append(t)
    return deduped
