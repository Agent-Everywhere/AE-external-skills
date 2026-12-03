// Small shared helpers.

export const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** "a, b ,c" -> ["a","b","c"] (empty items dropped). */
export const splitList = (s) => String(s || "").split(",").map(clean).filter(Boolean);

/** Case-insensitive containment (used for --exclude and --agency filters). */
export const has = (text, term) => clean(text).toLowerCase().includes(String(term).toLowerCase());

export const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 3) + "..." : String(s));

export const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

export const DEFAULT_TZ = "America/Chicago";

/** The calendar date (YYYY-MM-DD) of a moment in a time zone; due dates are local dates, so "today" must be too. Throws RangeError for an unknown zone. */
export function localDay(ms, tz = DEFAULT_TZ) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** encodeURIComponent leaves ! ' ( ) * alone; encode them too so a markdown link around the URL cannot break. */
export const encodePath = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** A bid in the shape every source produces. */
export function makeBid(fields) {
  return {
    source: "", key: "", id: "", title: "", agency: "", status: "",
    posted: "", due: "", due_time: "", url: "",
    place: "", location_note: "", contact: { name: "", email: "", phone: "" },
    matched: [],
    ...fields,
  };
}

export class SourceError extends Error {}

const escRx = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const wordRx = (w) => `(?<![a-z0-9])${escRx(w)}(?:s|es)?(?![a-z0-9])`; // whole word, a plural is fine
const kwWords = (kw) => clean(kw).toLowerCase().split(" ").filter(Boolean);

/** Every word of the keyword appears in the text as a whole word (any order, plurals allowed). Case-insensitive. */
export function allWordsMatch(text, kw) {
  const words = kwWords(kw);
  const t = clean(text).toLowerCase();
  return words.length > 0 && words.every((w) => new RegExp(wordRx(w)).test(t));
}

/** The keyword's words appear next to each other, in order, as whole words. Returns a short snippet or "". */
export function phraseSnippet(text, kw) {
  const words = kwWords(kw);
  if (!words.length) return "";
  const t = clean(text);
  const m = new RegExp(words.map(wordRx).join("\\s+"), "i").exec(t);
  if (!m) return "";
  const from = Math.max(0, m.index - 30);
  const to = m.index + m[0].length + 30;
  return `${from > 0 ? "..." : ""}${t.slice(from, to)}${to < t.length ? "..." : ""}`;
}

/** Plain text of an HTML fragment (tags dropped, common entities decoded). */
export function htmlText(s) {
  return clean(String(s ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
}
