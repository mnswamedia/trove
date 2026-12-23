-- Playlist items get their own rows, so adding a song never rewrites the whole list.
-- "_queue" and "_favorites" are playlists too. The old items column is left in place as a backup.
CREATE TABLE playlist_items (
  playlist_id TEXT NOT NULL,
  path TEXT NOT NULL,
  position REAL NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (playlist_id, path)
) WITHOUT ROWID;

ALTER TABLE playlists ADD COLUMN deleted_at INTEGER;

-- Old items are objects with a path, or plain path strings.
INSERT OR IGNORE INTO playlist_items (playlist_id, path, position, data_json)
SELECT p.id,
       CASE j.type WHEN 'object' THEN json_extract(j.value, '$.path') ELSE j.value END,
       j.key,
       CASE j.type WHEN 'object' THEN j.value ELSE '{}' END
FROM playlists p, json_each(CASE WHEN json_valid(p.items) THEN p.items ELSE '[]' END) j
WHERE (j.type = 'object' AND json_extract(j.value, '$.path') IS NOT NULL) OR j.type = 'text';

-- Changes already applied, so a retried request has no effect the second time.
CREATE TABLE sync_ops (
  id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Listening history older than a year is kept only as hourly totals.
CREATE TABLE play_hours (
  day_of_week INTEGER NOT NULL,
  hour_of_day INTEGER NOT NULL,
  plays INTEGER NOT NULL,
  PRIMARY KEY (day_of_week, hour_of_day)
) WITHOUT ROWID;

-- The same dispatch request always maps to the same run.
ALTER TABLE ingest_runs ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX idx_ingest_runs_request ON ingest_runs(request_id) WHERE request_id IS NOT NULL;
