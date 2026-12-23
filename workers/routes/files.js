/**
 * The library on Hugging Face. The token stays here. Songs never pass through this Worker: the app
 * gets a link that works for about an hour and loads the file straight from Hugging Face.
 *
 * GET /files[?cursor=]    One page of the file list. The X-Next-Cursor header leads to the next page.
 * GET /files/link?path=   {url, expiresAt} for one file.
 */
import { corsHeaders, HttpError, jsonResponse } from "../common.js";

const HUB = "https://huggingface.co";
const DEFAULT_LIFETIME_MS = 10 * 60 * 1000; // if a link does not say when it ends

export const bucketOf = (env) => env.HF_BUCKET || "mnswa/trove_dataset";

async function askHub(env, path) {
  if (!env.HF_TOKEN) throw new HttpError(503, "The HF_TOKEN secret is not set on the Worker.");
  let response;
  try {
    response = await fetch(`${HUB}${path}`, { headers: { Authorization: `Bearer ${env.HF_TOKEN}` }, redirect: "manual" });
  } catch (_) {
    throw new HttpError(502, "Hugging Face did not answer.");
  }
  if (response.status < 400) return response;
  // Not 401 or 403 here, because to the app those mean that its own key is wrong.
  if (response.status === 401 || response.status === 403) throw new HttpError(502, "Hugging Face did not accept the HF_TOKEN secret.");
  if (response.status === 404) throw new HttpError(404, "Not found on Hugging Face.");
  throw new HttpError(502, `Hugging Face answered with an error (${response.status}).`);
}

async function listPage(env, cursor) {
  const query = new URLSearchParams({ recursive: "true", ...(cursor && { cursor }) });
  const response = await askHub(env, `/api/buckets/${bucketOf(env)}/tree?${query}`);
  const next = response.headers.get("Link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  // Passed on unread, so a large library does not use up the Worker's CPU time.
  return new Response(response.body, {
    headers: {
      "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(),
      ...(next && { "X-Next-Cursor": new URL(next, HUB).searchParams.get("cursor") || "" })
    }
  });
}

async function linkTo(env, path) {
  if (!path || path.length > 1000 || /^\.{1,2}$/.test(path)) throw new HttpError(400, "Send the path of a file.");
  const response = await askHub(env, `/buckets/${bucketOf(env)}/resolve/${encodeURIComponent(path)}`);
  const target = response.headers.get("Location");
  const url = target && new URL(target, HUB);
  if (!url || url.protocol !== "https:" || url.origin === HUB) throw new HttpError(502, "Hugging Face did not give a link for this file.");
  const expires = Number(url.searchParams.get("Expires")) * 1000;
  return jsonResponse({ success: true, url: url.href, expiresAt: expires || Date.now() + DEFAULT_LIFETIME_MS });
}

/**
 * Deletes songs for good, with their covers and metadata. Returns the songs that are gone. A file that
 * was already missing counts as deleted.
 */
export async function deleteFiles(env, paths, extras) {
  if (!env.HF_TOKEN) throw new HttpError(503, "The HF_TOKEN secret is not set on the Worker.");
  let response;
  try {
    response = await fetch(`${HUB}/api/buckets/${bucketOf(env)}/batch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.HF_TOKEN}`, "Content-Type": "application/x-ndjson" },
      body: [...paths, ...extras].map((path) => `${JSON.stringify({ type: "deleteFile", path })}\n`).join("")
    });
  } catch (_) {
    throw new HttpError(502, "Hugging Face did not answer.");
  }
  if (response.status !== 200 && response.status !== 422) throw new HttpError(502, `Hugging Face could not delete the files (${response.status}).`);
  const { failed = [] } = await response.json().catch(() => ({}));
  if (response.status === 422 && !failed.length) throw new HttpError(502, "Hugging Face could not delete the files (422).");
  const kept = new Set(failed.filter((item) => !/not found|not exist|no such/i.test(item.error)).map((item) => item.path));
  return paths.filter((path) => !kept.has(path));
}

export async function handleFiles(request, env, url) {
  if (request.method === "GET" && url.pathname === "/files") return listPage(env, url.searchParams.get("cursor"));
  if (request.method === "GET" && url.pathname === "/files/link") return linkTo(env, url.searchParams.get("path"));
  throw new HttpError(404, "Unknown files route.");
}
