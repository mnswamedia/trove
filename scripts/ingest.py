#!/usr/bin/env python3
"""
Trove ingest, run by GitHub Actions.

For each song: download it, upload it, and only then record it in the manifest and ledger.
"""

import contextlib
import json
import os
import shutil
import signal
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from core.downloader import MediaDownloader, extract_video_id_from_str, is_bot_block, needs_expansion
from core.logger import (
    GITHUB_RUN_ID,
    JOB_ID,
    RunClosed,
    fetch_hf_token,
    log_event,
    parse_targets,
    send_telemetry_event,
)
from core.storage import Bucket, Library, StorageError, build_entry, kind_of
from core.warp import WarpTunnel

PLAYER_CLIENTS = os.getenv("YOUTUBE_PLAYER_CLIENTS", "android,ios,mweb,tv,web")
SAVE_EVERY = int(os.getenv("CHUNK_SIZE", "3"))
MAX_MIX_ITEMS = int(os.getenv("MAX_MIX_ITEMS", "100"))
MAX_WARP_RENEWALS = 3
# The Worker sends these, see workers/wrangler.toml. GitHub minutes can cost money.
MAX_MINUTES = int(os.getenv("MAX_MINUTES") or "90")
MAX_SONGS = int(os.getenv("MAX_SONGS") or "150")
MAX_FAILURES_IN_A_ROW = 5
RETRY_PAUSE = 15
MAX_LISTED = 1000  # songs shown in the app for one run
STOP_GRACE = 5 * 60  # seconds after the limit until the run is stopped by force

PLAYLIST_FIELDS = (
    "id",
    "filename",
    "path",
    "title",
    "format",
    "size_bytes",
    "artist",
    "duration",
    "duration_seconds",
    "youtube_url",
    "thumbnail_url",
    "ingested_at",
    "ingested_at_iso",
)


class IngestAborted(RuntimeError):
    """The run cannot continue. Songs saved so far are kept."""


class Cancelled(BaseException):
    """GitHub is stopping the job. A BaseException, so retry loops do not swallow it."""


def playlist_entry(entry: dict) -> dict:
    return {k: entry.get(k) for k in PLAYLIST_FIELDS}


def notify(event: str, **data) -> None:
    last = event in ("run_ended", "run_failed")
    send_telemetry_event(event, run_id=JOB_ID, retries=5 if last else 1, **data)


class Ingest:
    def __init__(self, bucket, library, downloader, warp=None, pause=None, deadline=None):
        self.bucket = bucket
        self.library = library
        self.downloader = downloader
        self.warp = warp
        self.pause = pause
        self.deadline = downloader.deadline = deadline
        self.kind = "video" if downloader.media_format == "mp4" else "audio"
        self.renewals = 0
        self.results: list[dict] = []
        self.unsaved: list[dict] = []
        self.saved = 0
        self.skipped = 0
        self.failures = 0  # in a row
        self.left_over = 0
        self.why_left = ""

    def out_of_time(self) -> bool:
        return self.deadline is not None and time.monotonic() >= self.deadline

    # --- network -------------------------------------------------------------------------------

    def renew_warp(self) -> bool:
        if not self.warp or self.renewals >= MAX_WARP_RENEWALS:
            return False
        self.renewals += 1
        notify(
            "phase_update",
            phase="network",
            warp_renews=self.renewals,
            phase_detail=f"YouTube asked for sign-in, renewing WARP ({self.renewals}/{MAX_WARP_RENEWALS})",
        )
        self.downloader.proxy = self.warp.renew()
        return self.downloader.proxy is not None

    def expand(self, targets: list[str]) -> list[str]:
        """Turn playlists and channels into single videos, leaving out songs already saved."""
        queue, seen, present = [], set(), []
        for target in targets:
            videos = [target]
            if needs_expansion(target) and not self.out_of_time():
                notify("phase_update", phase="expanding", phase_detail=f"Reading {target}")
                ok, videos, error = self.downloader.expand_target(target, max_mix_items=MAX_MIX_ITEMS)
                if not ok and is_bot_block(error) and self.renew_warp():
                    ok, videos, error = self.downloader.expand_target(target, max_mix_items=MAX_MIX_ITEMS)
                if not ok:
                    log_event("warn", "ingest:expand", target=target, error=error)
                    videos = [target]
            for url in videos:
                video_id = extract_video_id_from_str(url)
                if (video_id or url) in seen:
                    continue
                seen.add(video_id or url)
                if self.library.has(video_id, self.kind):
                    self.skipped += 1
                    entry = self.library.find(video_id, self.kind)
                    if entry:
                        present.append(playlist_entry(entry))
                else:
                    queue.append(url)

        items = []
        for index, url in enumerate(queue[:MAX_LISTED], 1):
            video_id = extract_video_id_from_str(url)
            meta = self.downloader.expanded_meta.get(video_id or url, {})
            items.append(
                {
                    "track_index": index,
                    "url": url,
                    "song_id": video_id,
                    "title": meta.get("title") or video_id or f"Track #{index}",
                    "duration_seconds": meta.get("duration_seconds") or 0,
                }
            )
        notify(
            "tracks_expanded",
            total_tracks=len(queue),
            skipped_tracks=self.skipped,
            pre_skipped_archive=self.skipped,
            format=self.downloader.media_format,
            phase="downloading" if queue else "finalizing",
            items=items,
            playlist_entries=present,
            phase_detail=f"{len(queue)} new, {self.skipped} already in the library",
        )
        return queue

    # --- songs ---------------------------------------------------------------------------------

    def fetch(self, url: str):
        result = self.downloader.download(url)
        if result.bot_blocked:
            if not self.renew_warp():
                raise IngestAborted(f"YouTube is blocking downloads: {result.error}")
            result = self.downloader.download(url)
            if result.bot_blocked:
                raise IngestAborted(f"YouTube is still blocking downloads after renewing WARP: {result.error}")
        if result.worth_retrying and not self.out_of_time():
            log_event("warn", "ingest:retry", what="download", url=url, error=result.error)
            self.downloader.clean()
            time.sleep(RETRY_PAUSE)
            result = self.downloader.download(url)
        return result

    def store(self, media: Path, meta: dict) -> dict:
        """Upload one song. The manifest entry is returned only when the upload succeeded."""
        now = datetime.now(timezone.utc)
        meta["loudness_lufs"] = self.downloader.measure_loudness(media)
        meta["trove_ingested_at"] = int(now.timestamp())
        meta["trove_ingested_at_iso"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        cover = self.downloader.make_cover(media)
        files = [
            (str(media), media.name),
            (json.dumps(meta, ensure_ascii=False, indent=1).encode(), f"metadata/{media.stem}.json"),
        ]
        if cover:
            files.append((str(cover), f"covers/{media.stem}.jpg"))
        entry = build_entry(media.name, meta, media.stat().st_size, now)
        entry["cover_path"] = f"covers/{media.stem}.jpg" if cover else ""
        self.bucket.write(files)
        media.unlink()
        return entry

    def save(self) -> None:
        """Publish songs that are already uploaded, then tell the app about them."""
        if not self.unsaved:
            return
        self.library.save()
        self.saved += len(self.unsaved)
        entries, self.unsaved = [playlist_entry(e) for e in self.unsaved], []
        notify(
            "phase_update",
            phase="uploading",
            uploaded_media=self.saved,
            playlist_entries=entries,
            phase_detail=f"{self.saved} saved to the library",
        )

    def process(self, index: int, total: int, url: str) -> None:
        video_id = extract_video_id_from_str(url)
        title = self.downloader.expanded_meta.get(video_id or url, {}).get("title") or ""
        base = {"track_index": index, "url": url, "song_id": video_id}
        notify(
            "item_started",
            **base,
            title=title,
            phase="downloading",
            phase_detail=f"Downloading {index}/{total}" + (f": {title}" if title else ""),
        )

        result = self.fetch(url)
        if result.status in ("filtered", "unavailable"):  # nothing is wrong with the run
            self.skipped += 1
            self.results.append({"url": url, "status": result.status, "message": result.error})
            status = "skipped_filter" if result.status == "filtered" else "skipped_unavailable"
            notify("item_ended", **base, title=title, status=status, error=result.error, skipped_tracks=self.skipped)
            return
        if result.status == "failed":
            self.fail(base, url, title, result.error)
            return
        try:
            for media, meta in result.files:
                entry = self.store(media, meta)
                self.library.add(entry)
                self.unsaved.append(entry)
        except StorageError as err:
            self.fail(base, url, title, str(err))
            return
        self.failures = 0
        self.results.append(
            {
                "id": entry["id"],
                "url": url,
                "title": entry["title"],
                "status": "success",
                "format": entry["format"],
                "size_bytes": entry["size_bytes"],
            }
        )
        notify(
            "item_ended",
            **{**base, "song_id": entry["id"]},
            title=entry["title"],
            status="succeeded",
            size_bytes=entry["size_bytes"],
            duration_seconds=entry["duration_seconds"],
            format=entry["format"],
        )

    def fail(self, base, url, title, error) -> None:
        log_event("error", "ingest:item", url=url, error=error)
        self.results.append({"url": url, "title": title or url, "status": "failed", "error": error})
        notify("item_ended", **base, title=title, status="failed", error=error)
        self.failures += 1
        if self.failures >= MAX_FAILURES_IN_A_ROW:
            raise IngestAborted(f"Stopped after {self.failures} failures in a row. The last one: {error}")

    def run(self, targets: list[str]) -> tuple[int, int]:
        queue = self.expand(targets)
        pause = self.pause if self.pause is not None else (4 if len(queue) > 10 else 10)
        try:
            for index, url in enumerate(queue, 1):
                if self.out_of_time() or index > MAX_SONGS:
                    self.left_over = len(queue) - index + 1
                    self.why_left = "song limit" if index > MAX_SONGS else "time limit"
                    break
                if index > 1:
                    time.sleep(pause)
                try:
                    self.process(index, min(len(queue), MAX_SONGS), url)
                finally:
                    self.downloader.clean()
                if len(self.unsaved) >= SAVE_EVERY:
                    self.save()
        finally:
            self.save()  # also on abort, so finished songs are never lost
        done = sum(r["status"] == "success" for r in self.results)
        failed = sum(r["status"] == "failed" for r in self.results)
        return done, failed


def write_report(bucket, ingest, started) -> str:
    path = f"ingests/ingest_{started.strftime('%Y%m%d_%H%M%S')}.json"
    report = {
        "job_id": JOB_ID,
        "run_id": GITHUB_RUN_ID,
        "start_time": started.isoformat(),
        "end_time": datetime.now(timezone.utc).isoformat(),
        "skipped": ingest.skipped,
        "left_over": ingest.left_over,
        "results": ingest.results,
    }
    try:
        bucket.write([(json.dumps(report, indent=1, ensure_ascii=False).encode(), path)])
        return path
    except StorageError as err:
        log_event("warn", "ingest:report", error=str(err))
        return ""


def main() -> int:
    deadline = time.monotonic() + MAX_MINUTES * 60
    token, purged = os.environ.get("HF_TOKEN", "").strip(), []
    if not token:
        token, purged = fetch_hf_token()
    bucket_id = os.environ.get("BUCKET_ID", "").strip()
    media_format = os.environ.get("MEDIA_FORMAT", "m4a").strip().lower()
    if not token or not bucket_id:
        raise IngestAborted("No Hugging Face token. Start the run from the app.")
    if not kind_of(media_format):
        raise IngestAborted(f"Unknown format: {media_format}")

    bucket = Bucket(bucket_id, token)
    library = Library(bucket)
    if os.environ.get("BACKFILL", "").lower() == "true":
        count = library.rebuild()
        log_event("success", "ingest:backfill", entries=count)
        notify(
            "run_ended",
            status="completed",
            phase="completed",
            phase_detail=f"Manifest rebuilt: {count} songs",
            succeeded_tracks=0,
            failed_tracks=0,
        )
        return 0

    targets = parse_targets(os.environ.get("TARGETS", ""))
    if not targets:
        raise IngestAborted("No valid links were given.")

    started = datetime.now(timezone.utc)
    notify(
        "run_started",
        total_tracks=len(targets),
        format=media_format,
        bucket_id=bucket_id,
        phase="setup",
        phase_detail="Reading the library",
    )
    library.load()
    library.forget(purged)

    workdir = tempfile.mkdtemp(prefix="trove_ingest_")
    warp = WarpTunnel()
    try:
        with warp as proxy:
            notify(
                "phase_update",
                phase="network",
                warp_active=bool(proxy),
                phase_detail="WARP tunnel active" if proxy else "Direct connection",
            )
            pause = os.getenv("PAUSE_SECONDS", "").strip()
            ingest = Ingest(
                bucket,
                library,
                MediaDownloader(workdir, media_format, PLAYER_CLIENTS, proxy),
                warp,
                int(pause) if pause.isdigit() else None,
                deadline,
            )
            done, failed = ingest.run(targets)
            report = write_report(bucket, ingest, started)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    summary = f"{done} imported, {ingest.skipped} skipped, {failed} failed"
    if ingest.left_over:
        summary += f", {ingest.left_over} left for the next run ({ingest.why_left})"
    log_event("info", "ingest:summary", message=summary)
    everything_failed = failed and not done
    notify(
        "run_failed" if everything_failed else "run_ended",
        status="failed" if everything_failed else "completed",
        phase="failed" if everything_failed else "completed",
        phase_detail=("Completed with errors: " if failed and done else "") + summary,
        succeeded_tracks=done,
        failed_tracks=failed,
        skipped_tracks=ingest.skipped,
        uploaded_media=ingest.saved,
        report_path=report,
    )
    return 1 if everything_failed else 0


def _cancelled(*_):
    raise Cancelled("The run was cancelled.")


def _overdue(*_):
    raise Cancelled("The run did not end in time and was stopped.")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _cancelled)
    signal.signal(signal.SIGINT, _cancelled)
    signal.signal(signal.SIGALRM, _overdue)
    signal.alarm(MAX_MINUTES * 60 + STOP_GRACE)  # whatever hangs, this ends it
    try:
        code = main()
    except RunClosed as closed:  # not an error, and nobody is waiting for a report
        log_event("info", "ingest:closed", message=str(closed))
        code = 0
    except (Exception, Cancelled) as err:  # tell the app about every failure, whatever caused it
        log_event("error", "ingest:fatal", type=type(err).__name__, error=str(err))
        with contextlib.suppress(RunClosed):
            notify("run_failed", status="failed", phase="failed", phase_detail=str(err)[:300], error=str(err)[:300])
        code = 1
    sys.exit(code)
