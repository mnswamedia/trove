const MODEL = "gemini-3.5-flash-lite";
const URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

/** One request to Gemini that is answered as JSON. Tries again when Gemini is busy. */
export async function callGemini(key, { system, contents, config = {}, retries = 2, timeout }) {
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: { temperature: 0, maxOutputTokens: 8192, responseMimeType: "application/json", thinkingConfig: { thinkingLevel: "minimal" }, ...config }
  });
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(URL, {
      method: "POST", headers: { "Content-Type": "application/json", "X-goog-api-key": key }, body, ...(timeout && { signal: AbortSignal.timeout(timeout) })
    });
    if (response.ok) return response.json();
    const text = await response.text().catch(() => "");
    if (![429, 500, 503].includes(response.status) || attempt >= retries) {
      throw Object.assign(new Error(`Gemini API HTTP ${response.status}: ${text.slice(0, 240)}`), { status: response.status });
    }
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
  }
}

/** The text of an answer, without the model's thoughts. */
export const answerText = (body) => (body?.candidates?.[0]?.content?.parts || []).filter((part) => !part.thought).map((part) => part.text || "").join("").trim();
