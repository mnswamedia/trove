/**
 * Listening statistics.
 *
 * POST /metrics/listen   One finished listen. The app sends it once a play counts (30 seconds or half the song).
 * GET  /metrics/summary  Totals, most played, recent songs and the busiest hour.
 * GET  /metrics/songs    Plays and last play of every song, and which songs are often played one after the other.
 */
import { HttpError, jsonResponse, readJson, str } from "../common.js";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, Math.trunc(Number(value) || 0)));

async function recordListen(db, body) {
  const path = str(body.path, 1000);
  if (!path) throw new HttpError(400, "Missing 'path'.");
  const now = Date.now();
  const seconds = clamp(body.seconds, 0, 24 * 60 * 60);
  const completed = body.completed ? 1 : 0;
  await db.batch([
    db.prepare(`
      INSERT INTO track_metrics
        (path, title, artist, duration, play_count, complete_count, first_played_at, last_played_at, total_play_time)
      VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?6, ?7)
      ON CONFLICT(path) DO UPDATE SET
        play_count = play_count + 1, complete_count = complete_count + ?5,
        total_play_time = total_play_time + ?7, last_played_at = ?6,
        title = ?2, artist = ?3, duration = ?4
    `).bind(path, str(body.title), str(body.artist), Number(body.duration) || 0, completed, now, seconds),
    // The hour and day come from the listener's clock. The Worker only knows UTC.
    db.prepare("INSERT INTO play_history (path, played_at, hour_of_day, day_of_week) VALUES (?, ?, ?, ?)")
      .bind(path, now, clamp(body.hour, 0, 23), clamp(body.day, 0, 6))
  ]);
  return jsonResponse({ success: true });
}

async function summary(db) {
  const [totals, top, recent, hour] = await db.batch([
    db.prepare("SELECT COUNT(*) AS tracks, SUM(play_count) AS plays, SUM(total_play_time) AS seconds FROM track_metrics"),
    db.prepare("SELECT path, title, artist, play_count FROM track_metrics ORDER BY play_count DESC LIMIT 10"),
    db.prepare("SELECT path, title, artist, last_played_at FROM track_metrics ORDER BY last_played_at DESC LIMIT 10"),
    db.prepare(`
      SELECT hour_of_day FROM (
        SELECT hour_of_day, 1 AS plays FROM play_history UNION ALL SELECT hour_of_day, plays FROM play_hours
      ) GROUP BY hour_of_day ORDER BY SUM(plays) DESC LIMIT 1
    `)
  ]);
  const total = totals.results[0] || {};
  return jsonResponse({
    success: true,
    tracks: total.tracks || 0,
    plays: total.plays || 0,
    seconds: Math.round(total.seconds || 0),
    mostPlayed: top.results,
    recent: recent.results,
    peakHour: hour.results[0]?.hour_of_day ?? null
  });
}

async function songs(db) {
  const [plays, pairs] = await db.batch([
    db.prepare("SELECT path, play_count, last_played_at FROM track_metrics ORDER BY last_played_at DESC LIMIT 10000"),
    db.prepare(`
      SELECT previous, path, COUNT(*) AS times FROM (
        SELECT path, played_at, LAG(path) OVER (ORDER BY played_at) AS previous, LAG(played_at) OVER (ORDER BY played_at) AS previous_at
        FROM (SELECT path, played_at FROM play_history ORDER BY played_at DESC LIMIT 5000)
      ) WHERE previous <> path AND played_at - previous_at < 1200000
      GROUP BY 1, 2 HAVING times > 1 ORDER BY times DESC LIMIT 1000
    `)
  ]);
  return jsonResponse({
    success: true,
    songs: plays.results.map((row) => [row.path, row.play_count, row.last_played_at]),
    pairs: pairs.results.map((row) => [row.previous, row.path, row.times])
  });
}

/** Runs weekly: fold old history into hourly totals and forget old sync IDs. */
export async function cleanUpHistory(db, now = Date.now()) {
  const cutoff = now - YEAR_MS;
  await db.batch([
    db.prepare(`
      INSERT INTO play_hours (day_of_week, hour_of_day, plays)
      SELECT day_of_week, hour_of_day, COUNT(*) FROM play_history WHERE played_at < ? GROUP BY 1, 2
      ON CONFLICT(day_of_week, hour_of_day) DO UPDATE SET plays = plays + excluded.plays
    `).bind(cutoff),
    db.prepare("DELETE FROM play_history WHERE played_at < ?").bind(cutoff),
    db.prepare("DELETE FROM sync_ops WHERE applied_at < ?").bind(now - 8 * WEEK_MS),
    db.prepare("DELETE FROM youtube_searches WHERE created_at < ?").bind(now - WEEK_MS),
    db.prepare("DELETE FROM playback WHERE updated_at < ?").bind(now - 8 * WEEK_MS),
    db.prepare("DELETE FROM ingest_items WHERE created_at < ?").bind(now - 26 * WEEK_MS),
    db.prepare("DELETE FROM ingest_runs WHERE created_at < ?").bind(now - 26 * WEEK_MS)
  ]);
}

export async function handleMetrics(request, env, url) {
  if (request.method === "POST" && url.pathname === "/metrics/listen") {
    return recordListen(env.DB, await readJson(request));
  }
  if (request.method === "GET" && url.pathname === "/metrics/summary") return summary(env.DB);
  if (request.method === "GET" && url.pathname === "/metrics/songs") return songs(env.DB);
  throw new HttpError(404, "Unknown metrics route.");
}
