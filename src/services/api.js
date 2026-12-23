import { settings } from "./settings.js";

export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export const hasWorker = () => Boolean(settings.workerUrl && settings.workerKey);

/** One request to the Trove Worker. Throws an ApiError with a message that can be shown to the user. */
export async function api(path, { method, params, body, timeout = 20000, signal, keepalive = false, withResponse = false, url = settings.workerUrl, key = settings.workerKey } = {}) {
  if (!url || !key) throw new ApiError("Add the Worker address and your API key in Settings first.");
  const query = params ? `?${new URLSearchParams(params)}` : "";
  const signals = [AbortSignal.timeout(timeout), signal].filter(Boolean);
  let response;
  try {
    response = await fetch(`${url}${path}${query}`, {
      method: method || (body ? "POST" : "GET"),
      headers: { Authorization: `Bearer ${key}`, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      keepalive, // lets a last message leave while the page closes
      signal: AbortSignal.any(signals)
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(navigator.onLine ? "The Worker did not answer." : "You are offline.");
  }
  const data = await response.json().catch(() => null);
  if (response.ok && data?.success !== false) return withResponse ? { data, response } : data;
  if (response.status === 401) throw new ApiError("The Worker did not accept your API key. Check it in Settings.", 401);
  throw new ApiError(data?.error || `The Worker answered with an error (${response.status}).`, response.status);
}
