/**
 * Where each device is, so another one can go on from there.
 *
 * GET /playback   The last song and position of every device, newest first.
 * PUT /playback   {device, name, path, title, artist, position, duration, list}  `list` holds the songs that follow.
 */
import { HttpError, jsonResponse, readJson, str } from "../common.js";

const MAX_LIST = 200;
const number = (value) => Math.max(0, Number(value) || 0);

export async function handlePlayback(request, env, url) {
  if (url.pathname !== "/playback") throw new HttpError(404, "Unknown playback route.");
  if (request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM playback ORDER BY updated_at DESC LIMIT 20").all();
    return jsonResponse({ success: true, devices: results.map(({ list_json: list, updated_at: updatedAt, ...row }) => ({ ...row, list: JSON.parse(list), updatedAt })) });
  }
  if (request.method !== "PUT") throw new HttpError(404, "Unknown playback route.");
  const body = await readJson(request);
  const device = str(body.device, 60);
  const path = str(body.path, 1000);
  if (!device || !path) throw new HttpError(400, "Missing 'device' or 'path'.");
  const list = (Array.isArray(body.list) ? body.list : []).slice(0, MAX_LIST).map((item) => str(item, 1000));
  await env.DB.prepare(`
    INSERT OR REPLACE INTO playback (device, name, path, title, artist, position, duration, list_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(device, str(body.name, 60), path, str(body.title), str(body.artist), number(body.position), number(body.duration), JSON.stringify(list), Date.now()).run();
  return jsonResponse({ success: true });
}
