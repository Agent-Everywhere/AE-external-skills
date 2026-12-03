// Source "esbd": the Texas ESBD (Electronic State Business Daily) list service, which covers Texas state agencies and many
// cities, counties, school districts and colleges. The public site's search page is a SuiteCommerce app that POSTs a JSON
// filter to this service and renders the reply; this module makes the same call. Read-only, open solicitations only.
import { SourceError, clean, encodePath, makeBid } from "./util.js";

export const BASE = "https://www.txsmartbuy.gov";
export const SERVICE_URL = `${BASE}/app/extensions/CPA/CPAMain/1.0.0/services/ESBD.Service.ss`;
export const PER_PAGE = 24;          // fixed by the service
export const MAX_PAGES = 40;         // per keyword: 960 rows is far more than any keyword should match
// The list reply has no description, so the ESBD's own search of the posting text is the only matching available.
const FIELD = "posting text (ESBD search)";
const OPEN = "1";                    // server-side status code: Posted (the service also returns Addendum Posted)

export class EsbdError extends SourceError {}

/** "11/7/2026" -> "2026-11-07" ("" when it is not a date). */
export function usDateToIso(s) {
  const m = clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return "";
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

/** "2026-11-07" -> "11/07/2026" (the format the service wants). */
export function isoToUsDate(iso) {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new EsbdError("date must look like YYYY-MM-DD");
  return `${m[2]}/${m[3]}/${m[1]}`;
}

/** The service puts the member number after the agency name ("Department Of Public Safety - 405"): drop it. */
function agencyLabel(name, number) {
  const n = clean(name);
  const suffix = ` - ${clean(number)}`;
  return number && n.endsWith(suffix) ? n.slice(0, -suffix.length) : n;
}

export function normalizeLine(l) {
  const id = clean(l.solicitationId);
  const internal = clean(l.internalid);
  return makeBid({
    source: "esbd",
    key: `esbd:${internal || id}`,
    id,
    title: clean(l.title),
    agency: agencyLabel(l.agencyName, l.agencyNumber),
    agency_number: clean(l.agencyNumber),
    status: clean(l.statusName),
    posted: usDateToIso(l.postingDate),
    due: usDateToIso(l.responseDue),
    due_time: clean(l.responseTime),
    url: `${BASE}/esbd/${encodePath(id)}`,
    place: "",
    location_note: "",
    class_codes: String(l.nigpCodes ?? "").split(";").map(clean).filter(Boolean),
  });
}

/** Validate one reply from the list service and return its rows plus paging info. */
export function parseListResponse(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new EsbdError("unexpected reply from the Texas bid board (not an object)");
  if (json.errorCode) throw new EsbdError(`the Texas bid board refused the request: ${json.errorCode}${json.errorMessage ? ` (${json.errorMessage})` : ""}`);
  if (!Array.isArray(json.lines)) throw new EsbdError("unexpected reply from the Texas bid board (no result list): the site layout may have changed");
  const total = Number(json.totalRecordsFound);
  return {
    rows: json.lines.map(normalizeLine),
    page: Number(json.page) || 1,
    perPage: Number(json.recordsPerPage) || PER_PAGE,
    total: Number.isFinite(total) ? total : json.lines.length,
  };
}

/** Every page of one keyword (open solicitations, optional posting-date window). */
export async function fetchAll({ http, keyword, since }) {
  const rows = [];
  let total = 0;
  let truncated = false;
  for (let page = 1; ; page++) {
    const body = { keyword, status: OPEN, page };
    if (since) body.startDate = isoToUsDate(since);
    const r = parseListResponse(await http.postJson(SERVICE_URL, body));
    total = r.total;
    rows.push(...r.rows);
    if (!r.rows.length || page * r.perPage >= r.total) break;
    if (page >= MAX_PAGES) { truncated = true; break; }
  }
  // A page that comes back empty (or short) before the reported total is reached means the check may be missing bids.
  return { rows, total, truncated, incomplete: !truncated && rows.length < total };
}

/** Search the ESBD: one server-side search per keyword, merged (OR) and de-duplicated; `matched` lists the keywords. */
export async function searchEsbd({ http, keywords, since }) {
  const merged = new Map();
  const truncated = [];
  const incomplete = [];
  const perKeyword = {};
  for (const kw of keywords) {
    perKeyword[kw] = 0;
    const r = await fetchAll({ http, keyword: kw, since });
    if (r.truncated) truncated.push(kw);
    if (r.incomplete) incomplete.push(`${kw}: got ${r.rows.length} of ${r.total}`);
    perKeyword[kw] += r.rows.length;
    for (const row of r.rows) {
      const prev = merged.get(row.key);
      if (prev) { if (!prev.matched.includes(kw)) { prev.matched.push(kw); prev.matched_in[kw] = FIELD; } } else merged.set(row.key, { ...row, matched: [kw], matched_in: { [kw]: FIELD } });
    }
  }
  const warnings = [];
  if (truncated.length) warnings.push(`WARNING: esbd: too many matches, the list was cut off at ${MAX_PAGES * PER_PAGE} for: ${truncated.join(", ")}. Some bids are missing; use more specific keywords.`);
  if (incomplete.length) warnings.push(`WARNING: esbd: the bid board stopped returning rows before its reported total for: ${incomplete.join("; ")}. This check may be incomplete; run it again later.`);
  return { rows: [...merged.values()], meta: { warnings, notes: [], per_keyword: perKeyword } };
}

/** doctor: one cheap request. */
export async function pingEsbd({ http }) {
  const r = parseListResponse(await http.postJson(SERVICE_URL, { keyword: "", status: OPEN, page: 1 }));
  return `${r.total} open solicitations in total`;
}
