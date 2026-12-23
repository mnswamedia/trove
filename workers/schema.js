/**
 * The database. The Worker brings it up to date by itself, so a deploy needs no extra step.
 * To change it, add an entry at the end. Never edit one that is already live.
 */
const MIGRATIONS = [
  // Tables that existed before migrations did. IF NOT EXISTS makes this safe on a live database.
  ["0001_init.sql", [
    `CREATE TABLE IF NOT EXISTS playlists (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       items TEXT NOT NULL DEFAULT '[]',
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS track_metrics (
       path TEXT PRIMARY KEY,
       title TEXT,
       artist TEXT,
       duration REAL DEFAULT 0,
       play_count INTEGER NOT NULL DEFAULT 1,
       complete_count INTEGER NOT NULL DEFAULT 0,
       first_played_at INTEGER NOT NULL,
       last_played_at INTEGER NOT NULL,
       total_play_time REAL DEFAULT 0
     )`,
    `CREATE TABLE IF NOT EXISTS play_history (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       path TEXT NOT NULL,
       played_at INTEGER NOT NULL,
       hour_of_day INTEGER NOT NULL,
       day_of_week INTEGER NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS ingest_runs (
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
     )`,
    `CREATE TABLE IF NOT EXISTS ingest_items (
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
     )`,
    `CREATE TABLE IF NOT EXISTS lyrics_cache (
       cache_key TEXT PRIMARY KEY,
       track_path TEXT NOT NULL,
       engine TEXT NOT NULL DEFAULT 'standard',
       data_json TEXT NOT NULL,
       sync_offset_sec REAL NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_track_metrics_play_count ON track_metrics(play_count DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_track_metrics_last_played ON track_metrics(last_played_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_play_history_played_at ON play_history(played_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_ingest_runs_created ON ingest_runs(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_ingest_items_run ON ingest_items(run_id, track_index ASC)`
  ]],
  ["0002_sync.sql", [
    // Playlist items get their own rows, so adding a song never rewrites the whole list.
    // "_queue" and "_favorites" are playlists too. The old items column stays as a backup.
    `CREATE TABLE playlist_items (
       playlist_id TEXT NOT NULL,
       path TEXT NOT NULL,
       position REAL NOT NULL,
       data_json TEXT NOT NULL DEFAULT '{}',
       PRIMARY KEY (playlist_id, path)
     ) WITHOUT ROWID`,
    `ALTER TABLE playlists ADD COLUMN deleted_at INTEGER`,
    // Old items are objects with a path, or plain path strings.
    `INSERT OR IGNORE INTO playlist_items (playlist_id, path, position, data_json)
     SELECT p.id,
            CASE j.type WHEN 'object' THEN json_extract(j.value, '$.path') ELSE j.value END,
            j.key,
            CASE j.type WHEN 'object' THEN j.value ELSE '{}' END
     FROM playlists p, json_each(CASE WHEN json_valid(p.items) THEN p.items ELSE '[]' END) j
     WHERE (j.type = 'object' AND json_extract(j.value, '$.path') IS NOT NULL) OR j.type = 'text'`,
    // Changes already applied, so a retried request has no effect the second time.
    `CREATE TABLE sync_ops (
       id TEXT PRIMARY KEY,
       applied_at INTEGER NOT NULL
     ) WITHOUT ROWID`,
    // Listening history older than a year is kept only as hourly totals.
    `CREATE TABLE play_hours (
       day_of_week INTEGER NOT NULL,
       hour_of_day INTEGER NOT NULL,
       plays INTEGER NOT NULL,
       PRIMARY KEY (day_of_week, hour_of_day)
     ) WITHOUT ROWID`,
    // The same dispatch request always maps to the same run.
    `ALTER TABLE ingest_runs ADD COLUMN request_id TEXT`,
    `CREATE UNIQUE INDEX idx_ingest_runs_request ON ingest_runs(request_id) WHERE request_id IS NOT NULL`
  ]],
  ["0003_library.sql", [
    // Corrections and the trash. The files on Hugging Face stay as they are until a song is purged.
    `CREATE TABLE track_edits (
       path TEXT PRIMARY KEY,
       title TEXT NOT NULL DEFAULT '',
       artist TEXT NOT NULL DEFAULT '',
       album TEXT NOT NULL DEFAULT '',
       cover_at INTEGER,
       trashed_at INTEGER,
       purged_at INTEGER,
       updated_at INTEGER NOT NULL
     ) WITHOUT ROWID`,
    `CREATE TABLE track_covers (path TEXT PRIMARY KEY, image TEXT NOT NULL)`,
    `CREATE TABLE playback (
       device TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       path TEXT NOT NULL,
       title TEXT,
       artist TEXT,
       position REAL NOT NULL,
       duration REAL NOT NULL,
       list_json TEXT NOT NULL DEFAULT '[]',
       updated_at INTEGER NOT NULL
     )`,
    // Playlists with rules fill themselves on the device.
    `ALTER TABLE playlists ADD COLUMN rules_json TEXT`
  ]],
  ["0004_youtube_searches.sql", [
    // Answers of the last day, because only about 100 searches a day are free.
    `CREATE TABLE youtube_searches (
       key TEXT PRIMARY KEY,
       result_json TEXT NOT NULL,
       created_at INTEGER NOT NULL
     ) WITHOUT ROWID`
  ]],
  ["0005_tags.sql", [
    // `source` changes with the title and artist. `edited` rows were corrected by hand.
    `CREATE TABLE track_tags (
       path TEXT PRIMARY KEY,
       tags_json TEXT NOT NULL,
       source TEXT NOT NULL,
       edited INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL
     ) WITHOUT ROWID`,
    `CREATE TABLE tag_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       approved INTEGER NOT NULL DEFAULT 0,
       automatic INTEGER NOT NULL DEFAULT 1,
       day TEXT NOT NULL DEFAULT '',
       calls INTEGER NOT NULL DEFAULT 0,
       failed_at INTEGER
     )`,
    `INSERT INTO tag_state (id) VALUES (1)`
  ]]
];

const applied = async (db) => new Set((await db.prepare("SELECT name FROM d1_migrations").all()).results.map((row) => row.name));

const ready = new WeakMap(); // database -> promise

/** Runs once per Worker instance. When nothing changed this costs a single small query. */
export function ensureSchema(db) {
  if (!ready.has(db)) {
    ready.set(db, migrate(db).catch((err) => {
      ready.delete(db);
      throw err;
    }));
  }
  return ready.get(db);
}

/** Each migration is one transaction together with its name, in the table that Wrangler also uses. */
export async function migrate(db) {
  let done = await applied(db).catch(() => null);
  if (!done) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`).run();
    done = new Set();
  }
  for (const [name, statements] of MIGRATIONS) {
    if (done.has(name)) continue;
    try {
      await db.batch([...statements, `INSERT INTO d1_migrations (name) VALUES ('${name}')`].map((sql) => db.prepare(sql)));
    } catch (err) {
      if (!(await applied(db)).has(name)) throw err; // otherwise another instance was faster
    }
  }
}
