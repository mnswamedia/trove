-- Tables that already exist in production. IF NOT EXISTS makes this safe to run on the live database.
CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  items TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS track_metrics (
  path TEXT PRIMARY KEY,
  title TEXT,
  artist TEXT,
  duration REAL DEFAULT 0,
  play_count INTEGER NOT NULL DEFAULT 1,
  complete_count INTEGER NOT NULL DEFAULT 0,
  first_played_at INTEGER NOT NULL,
  last_played_at INTEGER NOT NULL,
  total_play_time REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS play_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  played_at INTEGER NOT NULL,
  hour_of_day INTEGER NOT NULL,
  day_of_week INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_runs (
  id TEXT PRIMARY KEY,
  github_run_id TEXT,
  owner TEXT DEFAULT 'mnswamedia',
  repo TEXT DEFAULT 'trove',
  workflow TEXT DEFAULT 'ingest.yml',
  status TEXT NOT NULL DEFAULT 'queued',
  phase TEXT DEFAULT 'queued',
  phase_detail TEXT DEFAULT '',
  total_tracks INTEGER NOT NULL DEFAULT 0,
  succeeded_tracks INTEGER NOT NULL DEFAULT 0,
  failed_tracks INTEGER NOT NULL DEFAULT 0,
  skipped_tracks INTEGER NOT NULL DEFAULT 0,
  format TEXT DEFAULT 'm4a',
  bucket_id TEXT DEFAULT 'mnswa/trove_dataset',
  meta_json TEXT DEFAULT '{}',
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  track_index INTEGER NOT NULL,
  url TEXT NOT NULL,
  song_id TEXT,
  title TEXT,
  format TEXT DEFAULT 'm4a',
  size_bytes INTEGER DEFAULT 0,
  duration_seconds INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lyrics_cache (
  cache_key TEXT PRIMARY KEY,
  track_path TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'standard',
  data_json TEXT NOT NULL,
  sync_offset_sec REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_track_metrics_play_count ON track_metrics(play_count DESC);
CREATE INDEX IF NOT EXISTS idx_track_metrics_last_played ON track_metrics(last_played_at DESC);
CREATE INDEX IF NOT EXISTS idx_play_history_played_at ON play_history(played_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_runs_created ON ingest_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_items_run ON ingest_items(run_id, track_index ASC);
