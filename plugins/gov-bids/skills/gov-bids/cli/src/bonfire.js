// Source "bonfire": open opportunities on Bonfire public portals (many cities, counties and transit agencies). Each
// portal publishes its open list as JSON to its own public page, with no login:
//   GET https://<org>.bonfirehub.com/PublicPortal/getOpenPublicOpportunitiesSectionData
// The list has project name, reference number and close date only (no posting date, description or contact), so keywords
// are matched against the project name. Bonfire sits behind Cloudflare, which answers HTTP 429 after roughly 10 calls a
// minute from one address: calls are at least 7 seconds apart (start to start, so 13 portals stay under 10 calls in any 60 s), and a 429 skips that portal with a warning (and pauses
// before the next one). A run never fails because of Bonfire.
import { SourceError, allWordsMatch, clean, makeBid } from "./util.js";
import { HttpError } from "./http.js";

export const MIN_INTERVAL_MS = 7000;
export const BACKOFF_429_MS = 30000;
export const DEFAULT_ORGS = ["harriscountytx", "ridemetro", "dallascityhall", "dart", "fortworthtexas", "arlingtontx", "dentoncounty", "dallasisd", "garlandisd", "mesquiteisd", "galvestoncountytx", "fortbendcountytx", "txdot"];

// Readable names for the default portals; any other portal is shown by its portal name.
const ORG_NAMES = {
  harriscountytx: "Harris County",
  ridemetro: "METRO (Houston)",
  dallascityhall: "City of Dallas",
  dart: "DART (Dallas Area Rapid Transit)",
  fortworthtexas: "City of Fort Worth",
  arlingtontx: "City of Arlington",
  dentoncounty: "Denton County",
  dallasisd: "Dallas ISD",
  garlandisd: "Garland ISD",
  mesquiteisd: "Mesquite ISD",
  galvestoncountytx: "Galveston County",
  fortbendcountytx: "Fort Bend County",
  txdot: "TxDOT",
};

export class BonfireError extends SourceError {}

export const dataUrl = (org) => `https://${org}.bonfirehub.com/PublicPortal/getOpenPublicOpportunitiesSectionData`;
export const portalUrl = (org) => `https://${org}.bonfirehub.com/portal/?tab=openOpportunities`;
export const oppUrl = (org, projectId) => `https://${org}.bonfirehub.com/opportunities/${encodeURIComponent(projectId)}`;

/** "a, b" -> ["a","b"], each a plain portal name (lowercase letters, digits, hyphens): it becomes part of a host name. */
export function parseOrgs(list) {
  const orgs = [...new Set(list.map((o) => clean(o).toLowerCase()))].filter(Boolean);
  for (const o of orgs) if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(o)) throw new BonfireError(`--bonfire-orgs: "${o.length > 30 ? o.slice(0, 27) + "..." : o}" is not a Bonfire portal name (the part before .bonfirehub.com, for example harriscountytx)`);
  return orgs;
}

/** "2026-12-07 20:00:00" -> { date, time }. */
function closeParts(s) {
  const m = clean(s).match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
  return m ? { date: m[1], time: m[2] || "" } : { date: "", time: "" };
}

export function parseSection(json, org) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new BonfireError(`unexpected reply from the ${org} Bonfire portal (not an object)`);
  if (json.success !== 1 && json.success !== true) throw new BonfireError(`the ${org} Bonfire portal did not return its list (${clean(json.message) || "no reason given"})`);
  const projects = json.payload && json.payload.projects;
  if (projects === undefined || projects === null) return { projects: [], departments: {} };
  const list = Array.isArray(projects) ? projects : typeof projects === "object" ? Object.values(projects) : null;
  if (!list) throw new BonfireError(`unexpected reply from the ${org} Bonfire portal (no project list): the site layout may have changed`);
  const dep = json.payload.departments;
  return { projects: list, departments: dep && typeof dep === "object" && !Array.isArray(dep) ? dep : {} };
}

export function normalizeProject(p, org, departments = {}) {
  const projectId = clean(p.ProjectID);
  const close = closeParts(p.DateClose);
  const dept = departments[p.DepartmentID] && clean(departments[p.DepartmentID].DepartmentName);
  const name = ORG_NAMES[org] || org;
  return makeBid({
    source: "bonfire",
    key: `bonfire:${org}:${projectId}`,
    id: clean(p.ReferenceID),
    title: clean(p.ProjectName),
    agency: dept && dept.toLowerCase() !== "purchasing" ? `${name} (${dept})` : name,
    status: "Open",
    posted: "",
    due: close.date,
    due_time: close.time,
    url: oppUrl(org, projectId),
    portal_url: portalUrl(org),
  });
}

/** Every word of the keyword appears in the project name as a whole word (any order, plurals allowed). */
export const keywordMatches = allWordsMatch;

/**
 * Fetch each portal's open list (one request per portal, `http` paces them) and keep the projects whose name matches a
 * keyword. A portal that fails is reported in warnings and skipped; after a 429 the next call waits BACKOFF_429_MS, and
 * a second 429 in a row skips the remaining portals.
 */
export async function searchBonfire({ http, keywords, orgs = DEFAULT_ORGS, sleep, backoffMs = BACKOFF_429_MS }) {
  const rows = [];
  const warnings = [];
  const perOrg = {};
  const failedOrgs = [];
  let consecutive429 = 0;
  for (let i = 0; i < orgs.length; i++) {
    const org = orgs[i];
    if (consecutive429 >= 2) {
      warnings.push(`WARNING: bonfire: Bonfire rate-limited twice in a row; skipped ${orgs.slice(i).join(", ")}. Run again in a few minutes.`);
      failedOrgs.push(...orgs.slice(i));
      break;
    }
    if (consecutive429 === 1 && sleep) await sleep(backoffMs);
    let section;
    try {
      section = parseSection(await http.getJson(dataUrl(org)), org);
      consecutive429 = 0;
    } catch (e) {
      failedOrgs.push(org);
      if (e instanceof HttpError && e.status === 429) { consecutive429++; warnings.push(`WARNING: bonfire: ${org} skipped, Bonfire answered 429 (too many requests). It will be checked again next run.`); } else { consecutive429 = 0; warnings.push(`WARNING: bonfire: ${org} skipped: ${e.message}`); }
      continue;
    }
    perOrg[org] = section.projects.length;
    for (const p of section.projects) {
      if (!p || !p.ProjectID) continue;
      const matched = keywords.filter((k) => keywordMatches(p.ProjectName, k));
      if (!matched.length) continue;
      rows.push({ ...normalizeProject(p, org, section.departments), matched, matched_in: Object.fromEntries(matched.map((k) => [k, "project name"])) });
    }
  }
  if (orgs.length && failedOrgs.length === orgs.length) throw new BonfireError(`no Bonfire portal answered (${warnings.length ? warnings[0].replace(/^WARNING: bonfire: /, "") : "all skipped"})`);
  return { rows, meta: { warnings, notes: [], per_keyword: {}, per_org: perOrg, skipped_orgs: failedOrgs } };
}

/** doctor: one portal, one request (keeps the request count low). */
export async function pingBonfire({ http, orgs = DEFAULT_ORGS }) {
  const org = orgs[0];
  if (!org) throw new BonfireError("no Bonfire portals configured");
  const s = parseSection(await http.getJson(dataUrl(org)), org);
  return `${org} answered with ${s.projects.length} open opportunit${s.projects.length === 1 ? "y" : "ies"} (checked 1 of ${orgs.length} portals)`;
}
