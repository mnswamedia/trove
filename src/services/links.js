import { parseTargetsList } from "../../workers/youtube.js";

/** The links in a text. Words around them, for example from the share menu, are ignored. */
export function findLinks(text) {
  const words = String(text || "").split(/[\s,]+/).filter((word) =>
    /^https?:\/\/[^/]+\.[^/]+/i.test(word) || /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(word));
  return parseTargetsList(words);
}
