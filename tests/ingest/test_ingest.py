import json

import core.logger
import ingest as ingest_mod
import pytest
from core.downloader import MediaDownloader, Result
from core.logger import RunClosed
from core.storage import Bucket, Library, StorageError
from huggingface_hub.errors import EntryNotFoundError
from ingest import Ingest, IngestAborted


class FakeApi:
    """In-memory bucket. `broken` makes reads fail; `reject` makes uploads containing that text fail."""

    def __init__(self, files=None):
        self.files = dict(files or {})
        self.broken = False
        self.reject = None

    def download_bucket_files(self, _bucket, files, raise_on_missing_files):
        for remote, local in files:
            if self.broken:
                raise TimeoutError("network down")
            if remote not in self.files:
                raise EntryNotFoundError("missing")
            local.write_bytes(self.files[remote])

    def batch_bucket_files(self, _bucket, add=(), delete=()):
        for source, dest in add:
            if self.reject and self.reject in dest:
                raise OSError("upload rejected")
            self.files[dest] = source if isinstance(source, bytes) else open(source, "rb").read()
        for path in delete:
            del self.files[path]

    def list_bucket_tree(self, _bucket, prefix=None, recursive=True):
        class File:
            def __init__(self, path, size):
                self.path, self.size = path, size

        return [File(p, len(c)) for p, c in self.files.items() if not prefix or p.startswith(prefix)]


class FakeDownloader(MediaDownloader):
    def __init__(self, tmp, results=None, fmt="m4a"):
        super().__init__(str(tmp), fmt)
        self.results = results or {}

    def download(self, target):
        video_id = target[-11:]
        planned = self.results.get(video_id)
        if isinstance(planned, list):
            planned = planned.pop(0)
        if planned:
            return planned
        path = self.media_dir / f"Intro [{video_id}].{self.media_format}"
        path.write_bytes(b"audio" + video_id.encode())
        return Result("downloaded", [(path, {"id": video_id, "title": "Intro", "duration": 90})])

    def make_cover(self, media):
        return None

    def measure_loudness(self, media):
        return -9.5


@pytest.fixture(autouse=True)
def events(monkeypatch):
    sent = []
    monkeypatch.setattr(ingest_mod, "send_telemetry_event", lambda event, **kw: sent.append((event, kw)))
    monkeypatch.setattr(core.logger.time, "sleep", lambda _s: None)
    return sent


def url(video_id):
    return f"https://www.youtube.com/watch?v={video_id}"


A, B = "aaaaaaaaaaa", "bbbbbbbbbbb"


def setup(tmp_path, api, **kw):
    bucket = Bucket("me/bucket", "t", api=api)
    library = Library(bucket)
    library.load()
    return Ingest(bucket, library, FakeDownloader(tmp_path, **kw), pause=0)


def manifest(api):
    return json.loads(api.files["downloads.json"])


def test_network_failure_never_looks_like_an_empty_library():
    api = FakeApi({"downloads.json": b"[]"})
    api.broken = True
    with pytest.raises(StorageError):
        Library(Bucket("b", "t", api=api)).load()


def test_damaged_or_missing_manifest_stops_the_run():
    for files in ({"downloads.json": b"{oops"}, {"all_songs.txt": b"youtube abc"}):
        with pytest.raises(StorageError):
            Library(Bucket("b", "t", api=FakeApi(files))).load()


def test_same_title_songs_do_not_overwrite_each_other(tmp_path):
    api = FakeApi()
    assert setup(tmp_path, api).run([url(A), url(B)]) == (2, 0)
    assert {e["id"] for e in manifest(api)} == {A, B}
    assert api.files[f"Intro [{A}].m4a"] != api.files[f"Intro [{B}].m4a"]
    assert manifest(api)[0]["loudness_lufs"] == -9.5


def test_failed_upload_is_not_recorded(tmp_path, events):
    api = FakeApi()
    api.reject = A
    assert setup(tmp_path, api).run([url(A), url(B)]) == (1, 1)
    assert [e["id"] for e in manifest(api)] == [B]
    assert A not in api.files["all_songs.txt"].decode()
    assert any(e == "item_ended" and kw["status"] == "failed" for e, kw in events)


def test_backup_is_made_and_manifest_cannot_shrink(tmp_path):
    old = json.dumps([{"id": "old", "path": "old.m4a"}]).encode()
    api = FakeApi({"downloads.json": old})
    run = setup(tmp_path, api)
    run.run([url(A)])
    assert [c for p, c in api.files.items() if p.startswith("backups/")] == [old]
    run.library.entries = []
    run.library._dirty = True
    with pytest.raises(StorageError):
        run.library.save()


def test_audio_does_not_block_the_video_version(tmp_path):
    api = FakeApi(
        {
            "downloads.json": json.dumps([{"id": A, "path": "a.m4a"}]).encode(),
            "all_songs.txt": f"youtube {A}\nyoutube {B}\n".encode(),
        }
    )
    library = setup(tmp_path, api).library
    assert library.has(A, "audio") and not library.has(A, "video")
    assert library.has(B, "audio") and library.has(B, "video")  # old ledger line, format unknown


def test_bot_block_aborts_but_keeps_finished_songs(tmp_path):
    api = FakeApi()
    blocked = Result("failed", error="Sign in to confirm you're not a bot")
    with pytest.raises(IngestAborted):
        setup(tmp_path, api, results={B: blocked}).run([url(A), url(B)])
    assert [e["id"] for e in manifest(api)] == [A]


def test_filtered_songs_are_not_called_duplicates(tmp_path, events):
    api = FakeApi()
    setup(tmp_path, api, results={A: Result("filtered", error="Short")}).run([url(A)])
    assert [kw["status"] for e, kw in events if e == "item_ended"] == ["skipped_filter"]


def test_rebuild_drops_songs_that_are_not_in_the_bucket():
    api = FakeApi(
        {
            "downloads.json": json.dumps(
                [{"id": "ghost", "path": "ghost.m4a"}, {"id": A, "path": "a.m4a", "title": "A"}]
            ).encode(),
            "a.m4a": b"1",
            "covers/a.jpg": b"1",
            "b.mp4": b"22",
            "metadata/b.json": json.dumps({"id": B, "title": "Bee"}).encode(),
        }
    )
    library = Library(Bucket("b", "t", api=api))
    assert library.rebuild() == 2
    by_id = {e["id"]: e for e in manifest(api)}
    assert by_id[A]["cover_path"] == "covers/a.jpg" and by_id[B]["title"] == "Bee"


def test_token_comes_from_the_worker_and_is_hidden(monkeypatch, capsys):
    from core import logger

    sent = []

    class Answer:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self, *_):
            return b'{"success": true, "hf_token": "hf_from_worker"}'

    def urlopen(request, timeout):
        sent.append((request.full_url, request.get_header("Authorization"), request.data))
        return Answer()

    monkeypatch.setattr(logger.urllib.request, "urlopen", urlopen)
    assert logger.fetch_hf_token() == ("", [])  # a run that the app did not start
    monkeypatch.setattr(logger, "CF_WORKER_URL", "https://w.test/ingest/update")
    monkeypatch.setattr(logger, "CF_WORKER_TOKEN", "run-token")
    monkeypatch.setattr(logger, "JOB_ID", "run_1")
    assert logger.fetch_hf_token() == ("hf_from_worker", [])
    assert sent == [("https://w.test/ingest/token", "Bearer run-token", b'{"run_id": "run_1"}')]
    assert capsys.readouterr().out == "::add-mask::hf_from_worker\n"


def ids(count):
    return [f"{i:011d}" for i in range(count)]


def test_stops_after_repeated_failures(tmp_path):
    songs = ids(20)
    run = setup(tmp_path, FakeApi(), results={i: Result("failed", error="HTTP Error 403") for i in songs[1:]})
    with pytest.raises(IngestAborted, match="5 failures in a row"):
        run.run([url(i) for i in songs])
    assert len(run.results) == 6
    assert len(manifest(run.bucket.api)) == 1  # the good one is kept


def test_retries_once_but_not_when_the_video_is_gone(tmp_path, events):
    calls = []
    run = setup(tmp_path, FakeApi(), results={A: [Result("failed", error="HTTP Error 503"), None]})
    download = run.downloader.download
    run.downloader.download = lambda target: calls.append(target) or download(target)
    assert run.run([url(A)]) == (1, 0)
    assert len(calls) == 2
    calls.clear()
    run.downloader.results = {B: Result("unavailable", error="Private video")}
    assert run.run([url(B)]) == (1, 0)
    assert len(calls) == 1
    assert [kw["status"] for e, kw in events if e == "item_ended"][-1] == "skipped_unavailable"


def test_time_and_song_limits_leave_the_rest(tmp_path, monkeypatch):
    monkeypatch.setattr(ingest_mod, "MAX_SONGS", 2)
    run = setup(tmp_path, FakeApi())
    assert run.run([url(i) for i in ids(5)]) == (2, 0)
    assert (run.left_over, run.why_left) == (3, "song limit")

    late = setup(tmp_path, FakeApi())
    late.deadline = 0
    assert late.run([url(A)]) == (0, 0)
    assert (late.left_over, late.why_left) == (1, "time limit")


def test_stopping_in_the_app_ends_the_job_and_keeps_songs(tmp_path, monkeypatch):
    api = FakeApi()
    run = setup(tmp_path, api)

    def report(event, **kw):
        if event == "item_started" and kw["track_index"] == 2:
            raise RunClosed("stopped")

    monkeypatch.setattr(ingest_mod, "send_telemetry_event", report)
    with pytest.raises(RunClosed):
        run.run([url(A), url(B)])
    assert [e["id"] for e in manifest(api)] == [A]


def test_a_closed_run_is_reported_once_and_a_second_job_gets_no_token(monkeypatch):
    from core import logger

    codes = []

    def urlopen(request, timeout):
        codes.append(request.full_url)
        raise logger.urllib.error.HTTPError(request.full_url, 401, "closed", {}, None)

    monkeypatch.setattr(logger.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(logger, "_closed", False)
    for name, value in {"CF_WORKER_URL": "https://w.test/ingest/update", "CF_WORKER_TOKEN": "t", "JOB_ID": "r"}.items():
        monkeypatch.setattr(logger, name, value)
    with pytest.raises(RunClosed):
        logger.fetch_hf_token()
    with pytest.raises(RunClosed):
        logger.send_telemetry_event("phase_update")
    logger.send_telemetry_event("run_failed")  # nobody is listening any more
    assert len(codes) == 2


def test_yt_dlp_errors_are_sorted_into_gone_and_worth_a_retry(tmp_path, monkeypatch):
    from core import downloader

    def answer(stderr, stdout=""):
        done = downloader.subprocess.CompletedProcess([], 1, stdout, stderr)
        monkeypatch.setattr(downloader.subprocess, "run", lambda *a, **kw: done)
        return MediaDownloader(str(tmp_path)).download(url(A))

    assert answer("ERROR: [youtube] x: Private video. Sign in if you've been granted access").status == "unavailable"
    assert answer("ERROR: [youtube] x: Video unavailable").status == "unavailable"
    assert answer("ERROR: unable to download video data: HTTP Error 403: Forbidden").worth_retrying
    blocked = answer("ERROR: [youtube] x: Sign in to confirm you're not a bot")
    assert blocked.bot_blocked and not blocked.worth_retrying
    assert answer("", "File is larger than max-filesize (3 > 2 bytes). Aborting.").status == "filtered"


def test_songs_deleted_in_the_app_can_be_downloaded_again():
    rows = [
        {"id": "aaaaaaaaaaa", "path": "Gone.m4a", "ingested_at": 100},
        {"id": "bbbbbbbbbbb", "path": "Again.m4a", "ingested_at": 900},
        {"id": "ccccccccccc", "path": "Stays.m4a", "ingested_at": 100},
    ]
    ledger = b"youtube aaaaaaaaaaa audio\nyoutube aaaaaaaaaaa\nyoutube bbbbbbbbbbb audio\nyoutube ccccccccccc audio\n"
    api = FakeApi({"downloads.json": json.dumps(rows).encode(), "all_songs.txt": ledger})
    library = Library(Bucket("b", "t", api))
    library.load()
    library.forget([{"path": "Gone.m4a", "at": 500}, {"path": "Again.m4a", "at": 500}])
    assert not library.has("aaaaaaaaaaa", "audio")
    assert library.has("bbbbbbbbbbb", "audio")  # downloaded again after it was deleted
    library.save()  # smaller than before, and that is right
    assert [e["path"] for e in json.loads(api.files["downloads.json"])] == ["Again.m4a", "Stays.m4a"]
    assert b"aaaaaaaaaaa" not in api.files["all_songs.txt"]
