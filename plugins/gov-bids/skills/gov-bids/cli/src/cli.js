// gov-bids: read-only check of public government bid boards (federal, Texas state, and city/county/transit portals).
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { EsbdError, pingEsbd } from "./esbd.js";
import { SamError, pingSam } from "./sam.js";
import { BeaconbidError, pingBeaconbid } from "./beaconbid.js";
import { BonfireError, DEFAULT_ORGS, MIN_INTERVAL_MS, pingBonfire, parseOrgs } from "./bonfire.js";
import { SOURCE_NAMES, gather } from "./sources.js";
import { createHttp, HttpError, VERSION } from "./http.js";
import { renderSearch, renderWatch } from "./output.js";
import { ENV_VAR, TeamsError, buildPayloads, postToTeams, selectForTeams } from "./teams.js";
import { StateError, closingSoon, diff, ensureWritable, loadState, saveState } from "./watch.js";
import { DEFAULT_TZ, localDay, splitList } from "./util.js";
import { ProfileError, loadProfile, withKeywords } from "./profile.js";

const HELP = `gov-bids ${VERSION}: check public government bid boards for new bids. Read-only, no login.

Sources (all public): esbd = Texas state agencies and many local agencies (Texas ESBD); sam = federal (SAM.gov);
bonfire = cities, counties and transit agencies on Bonfire portals;
beaconbid = City of Houston and other agencies on BeaconBid (needs --beaconbid-file, saved from a real browser; see the skill).

Usage:
  gov-bids search  --profile FILE | --keywords "diesel,fleet maintenance" [--sources esbd,sam,bonfire,beaconbid] [--state-code TX] [--since YYYY-MM-DD] [--beaconbid-file FILE] [--limit N] [--json]
  gov-bids watch   --profile FILE | --keywords "diesel,fleet maintenance" [--state FILE] [--beaconbid-file FILE] [--json] [--teams-webhook URL] [--always]
  gov-bids notify-teams --keywords "..." --webhook URL [--state FILE] [--always] [--dry-run]
  gov-bids notify-teams --webhook URL --test
  gov-bids doctor [--sources ...]

Options:
  --keywords LIST       comma-separated; a bid matches if it matches ANY keyword (each is searched separately); all are "core"
  --profile FILE        a fit profile (JSON: core, adjacent, exclude, exclude_agency lists; or the name of a bundled one such
                        as heavy-truck-repair). Every bid gets a tier: core or adjacent (partner/sub or confirm capability);
                        bids that hit only exclude terms are dropped. With --keywords, those words are added as core.
  --exclude LIST        drop bids whose title contains any of these words
  --sources LIST        ${SOURCE_NAMES.join(" | ")} (default: esbd, sam, bonfire, plus beaconbid when --beaconbid-file is given)
  --state-code XX       federal bids: keep only this place-of-performance state (default TX); a federal bid that states
                        no place of performance is kept and flagged "location not stated"
  --hide-unknown-location   drop the federal bids flagged "location not stated" / "state not stated"
  --bonfire-orgs LIST   Bonfire portal names (default: ${DEFAULT_ORGS.join(",")})
  --beaconbid-file FILE the JSON that browser/beaconbid.js returned on a BeaconBid page (BeaconBid blocks the CLI itself); its bids
                        are matched, tiered and watched like the other sources. Ignored if --sources leaves out beaconbid
  --tz ZONE             time zone that decides what "today" is for past-due, closing-soon and ordering (default ${DEFAULT_TZ})
  --since YYYY-MM-DD    only bids posted on or after this date (Bonfire lists no posting date, so it is not narrowed)
  --limit N             search only: show at most N rows (default 50; 0 = all)
  --agency LIST         keep only agencies whose name contains any of these
  --exclude-agency LIST drop agencies whose name contains any of these
  --state FILE          watch: where seen bids are remembered (default ~/.gov-bids/state.json)
  --teams-webhook URL   watch: also post new bids to a Microsoft Teams webhook
  --webhook URL         notify-teams: the Teams webhook URL
                        Prefer the environment variable ${ENV_VAR}: a flag value shows up in shell history and process lists.
  --always              post to Teams even when there is nothing new
  --dry-run             watch/notify-teams: print the Teams message, post nothing, save no state
  --json                machine-readable output
`;

const VALUE_FLAGS = new Set(["keywords", "profile", "exclude", "sources", "state-code", "since", "tz", "limit", "agency", "exclude-agency", "bonfire-orgs", "beaconbid-file", "state", "teams-webhook", "webhook"]);
const BOOL_FLAGS = new Set(["json", "always", "dry-run", "test", "help", "version", "hide-unknown-location"]);

export class UsageError extends Error {}

/** Today's date (YYYY-MM-DD) in the --tz zone (default America/Chicago): bid due dates are local dates, not UTC. */
export function pickToday(flags, nowMs) {
  const tz = flags.tz === undefined ? DEFAULT_TZ : String(flags.tz);
  try { return localDay(nowMs, tz); } catch { throw new UsageError(`--tz: "${safe(tz)}" is not a time zone name (for example America/Chicago)`); }
}

/** A token from the command line, safe to show in an error: anything that looks like a URL or a secret is hidden. */
export function safe(v) {
  const t = String(v);
  return /[a-z][a-z0-9+.-]*:|\/\/|[?=&@%]/i.test(t) || t.length > 30 ? "[hidden]" : t;
}

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") { flags.help = true; continue; }
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (BOOL_FLAGS.has(name)) { flags[name] = true; continue; }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown option --${safe(name)} (see --help)`);
    let v = eq === -1 ? argv[++i] : a.slice(eq + 1);
    if (v === undefined || (eq === -1 && v.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    flags[name] = v;
  }
  return { flags, positional };
}

/** The words to search and, with --profile, the profile that tiers the results (null without one). */
async function needSearch(flags) {
  const keywords = [...new Set(splitList(flags.keywords))];
  if (flags.profile === undefined) {
    if (!keywords.length) throw new UsageError('--keywords or --profile is required, for example --keywords "diesel,fleet maintenance,generator"');
    return { keywords, profile: null };
  }
  const profile = withKeywords(await loadProfile(flags.profile), keywords);
  return { keywords: profile.search, profile };
}

const tierCounts = (rows) => ({ core: rows.filter((r) => r.tier !== "adjacent").length, adjacent: rows.filter((r) => r.tier === "adjacent").length });

function validateSince(since) {
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new UsageError("--since must look like YYYY-MM-DD");
}

function pickSources(flags) {
  // beaconbid is never fetched over the network: by default it runs only when a capture file is given.
  if (flags.sources === undefined) return SOURCE_NAMES.filter((s) => s !== "beaconbid" || flags["beaconbid-file"] !== undefined);
  const list = [...new Set(splitList(flags.sources).map((s) => s.toLowerCase()))];
  if (!list.length) throw new UsageError(`--sources needs at least one of ${SOURCE_NAMES.join(", ")}`);
  for (const s of list) if (!SOURCE_NAMES.includes(s)) throw new UsageError(`unknown source "${safe(s)}"; use ${SOURCE_NAMES.join(", ")}`);
  return SOURCE_NAMES.filter((s) => list.includes(s));
}

function pickStateCode(flags) {
  const code = String(flags["state-code"] ?? "TX").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new UsageError("--state-code must be a two-letter state code such as TX");
  return code;
}

function pickOrgs(flags) {
  if (flags["bonfire-orgs"] === undefined) return [...DEFAULT_ORGS];
  try {
    const orgs = parseOrgs(splitList(flags["bonfire-orgs"]));
    if (!orgs.length) throw new UsageError("--bonfire-orgs needs at least one Bonfire portal name");
    return orgs;
  } catch (e) { if (e instanceof BonfireError) throw new UsageError(e.message); throw e; }
}

export async function main(argv, io = {}) {
  const stdout = io.stdout || ((s) => process.stdout.write(s));
  const stderr = io.stderr || ((s) => process.stderr.write(s));
  const env = io.env || process.env;
  const now = io.now || (() => Date.now());
  const sleep = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  // One paced client per source (each host has its own pacing): ESBD about 1 request per 750 ms, SAM.gov 1 per second,
  // Bonfire 1 per 7 seconds and no retries (a 429 skips that portal).
  const mk = (label, minIntervalMs, extra = {}) => createHttp({
    fetchImpl: io.fetchImpl, sleep: io.sleep, now, label,
    minIntervalMs: io.minIntervalMs !== undefined ? io.minIntervalMs : minIntervalMs,
    ...(io.backoffMs !== undefined ? { backoffMs: io.backoffMs } : {}),
    ...extra,
  });
  const https = io.https || {
    esbd: mk("the Texas bid board", 750),
    sam: mk("SAM.gov", 1000, { timeoutMs: 30000, accept: "*/*" }),
    bonfire: mk("Bonfire", MIN_INTERVAL_MS, { timeoutMs: 30000, maxRetries: 0 }),
  };
  try {
    const { flags, positional } = parseArgs(argv);
    if (flags.version) { stdout(VERSION + "\n"); return 0; }
    const cmd = positional[0];
    if (flags.help || !cmd || cmd === "help") { stdout(HELP); return cmd || flags.help ? 0 : 2; }
    if (positional.length > 1) throw new UsageError("unexpected extra argument (a value without its --option, or keywords that need quotes); see --help");

    if (cmd === "doctor") {
      const sources = pickSources(flags);
      const orgs = pickOrgs(flags);
      const pings = { esbd: () => pingEsbd({ http: https.esbd }), sam: () => pingSam({ http: https.sam }), bonfire: () => pingBonfire({ http: https.bonfire, orgs }), beaconbid: () => pingBeaconbid({ file: flags["beaconbid-file"] }) };
      const results = await Promise.all(sources.map(async (s) => {
        try { return { s, ok: true, text: await pings[s]() }; } catch (e) { return { s, ok: false, text: e && e.message ? e.message : String(e) }; }
      }));
      let out = `gov-bids ${VERSION} (node ${process.versions.node})\n`;
      for (const r of results) out += `${r.ok ? "ok    " : "FAILED"} ${r.s}: ${r.text}\n`;
      const okCount = results.filter((r) => r.ok).length;
      out += okCount === results.length ? "All sources answered.\n" : okCount ? `${okCount} of ${results.length} sources answered; a run still works with the ones that do.\n` : "No source answered.\n";
      stdout(out);
      return okCount ? 0 : 1;
    }

    if (cmd === "search") {
      const { keywords, profile } = await needSearch(flags);
      validateSince(flags.since);
      const limit = flags.limit === undefined ? 50 : Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 0) throw new UsageError("--limit must be a whole number (0 = no limit)");
      const sources = pickSources(flags);
      const g = await gather({ https, sources, keywords, since: flags.since, stateCode: pickStateCode(flags), orgs: pickOrgs(flags), today: pickToday(flags, now()), sleep, exclude: splitList(flags.exclude), agencies: splitList(flags.agency), excludeAgencies: splitList(flags["exclude-agency"]), hideUnknown: !!flags["hide-unknown-location"], profile, beaconbidFile: flags["beaconbid-file"], now: now() });
      const total = g.rows.length;
      const rows = limit && total > limit ? g.rows.slice(0, limit) : g.rows;
      if (!g.answered.length) { stderr(`gov-bids: no source answered:\n${g.warnings.join("\n")}\n`); return 1; }
      if (flags.json) stdout(JSON.stringify({ count: rows.length, total, by_tier: tierCounts(g.rows), profile: profile ? profile.name || flags.profile : null, keywords, sources_answered: g.answered, sources: g.sources, warnings: g.warnings, notes: g.notes, rows }, null, 2) + "\n");
      else stdout(renderSearch({ rows, total, sources: g.sources, warnings: g.warnings, notes: g.notes, grouped: !!profile }));
      return 0;
    }

    if (cmd === "watch" || cmd === "notify-teams") {
      const isNotify = cmd === "notify-teams";
      const webhook = (isNotify ? flags.webhook || flags["teams-webhook"] : flags["teams-webhook"] || flags.webhook) || env[ENV_VAR] || "";
      if (isNotify && !webhook) throw new UsageError(`notify-teams needs a Teams webhook URL: pass --webhook URL or set ${ENV_VAR}`);
      if (flags.limit !== undefined) throw new UsageError("--limit is not used by watch (it must see every bid to know which are new)");

      if (isNotify && flags.test) {
        const payload = { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", wrap: true, text: "Government bids: test message. If you can read this, the daily bid alert can post here." }] } }] };
        if (flags["dry-run"]) { stdout(JSON.stringify(payload, null, 2) + "\n"); return 0; }
        await postToTeams({ url: webhook, payload, fetchImpl: io.teamsFetchImpl || io.fetchImpl });
        stdout("Teams accepted the test message.\n");
        return 0;
      }

      const { keywords, profile } = await needSearch(flags);
      validateSince(flags.since);
      const sources = pickSources(flags);
      const statePath = resolve(flags.state || join(homedir(), ".gov-bids", "state.json"));
      const dry = !!flags["dry-run"];
      const prev = await loadState(statePath);
      if (!dry) await ensureWritable(statePath); // before anything is posted
      const g = await gather({ https, sources, keywords, since: flags.since, stateCode: pickStateCode(flags), orgs: pickOrgs(flags), today: pickToday(flags, now()), sleep, exclude: splitList(flags.exclude), agencies: splitList(flags.agency), excludeAgencies: splitList(flags["exclude-agency"]), hideUnknown: !!flags["hide-unknown-location"], profile, beaconbidFile: flags["beaconbid-file"], now: now() });
      if (!g.answered.length) { stderr(`gov-bids: no source answered, so nothing was checked and no state was saved:\n${g.warnings.join("\n")}\n`); return 1; }
      const { warnings, notes } = g;
      const today = pickToday(flags, now());
      const checked = [...g.answered, ...g.portals.map((o) => `bonfire:${o}`)];
      const first = diff({ prev, rows: g.rows, today, checked });
      const { baseline, firstFor, fresh, firstRows } = first;
      const closing = closingSoon(g.rows, today, 7);

      const wantPost = !!webhook && (fresh.length > 0 || !!flags.always);
      // With Teams, only the bids actually listed in a card are marked as seen; the rest are reported again next run.
      const sel = wantPost ? selectForTeams(fresh, today) : { listed: fresh, unlisted: [] };
      const payloads = wantPost ? buildPayloads({ rows: sel.listed, unlisted: sel.unlisted.length, baseline, keywords: profile ? [profile.name || "your profile"] : keywords }) : [];
      const { state } = diff({ prev, rows: g.rows, today, mark: sel.listed, checked });

      if (dry) {
        if (payloads.length) stdout(JSON.stringify(payloads, null, 2) + "\n");
        else stdout("dry run: nothing would be posted to Teams.\n");
        for (const m of warnings) stdout(m + "\n");
        stdout(`dry run: ${fresh.length} new${baseline ? " (first check)" : ""}${firstRows.length ? `, ${firstRows.length} more from a first check of ${firstFor.join(", ")} (not posted to Teams)` : ""}${payloads.length ? `, ${payloads.length} Teams card${payloads.length === 1 ? "" : "s"}` : ""}; nothing posted, no state saved.\n`);
        return 0;
      }

      let teams = "";
      let teamsError = null;
      if (wantPost) {
        let sent = 0;
        try {
          for (const pl of payloads) {
            if (sent) await sleep(1000);
            await postToTeams({ url: webhook, payload: pl, fetchImpl: io.teamsFetchImpl || io.fetchImpl });
            sent++;
          }
          teams = `posted ${sel.listed.length} bid${sel.listed.length === 1 ? "" : "s"} in ${payloads.length} message${payloads.length === 1 ? "" : "s"}${sel.unlisted.length ? `, plus a note that ${sel.unlisted.length} more were not listed` : ""}.`;
        } catch (e) { teamsError = e; teams = `FAILED after ${sent} of ${payloads.length} message${payloads.length === 1 ? "" : "s"} (see error)`; }
      } else if (webhook) teams = "nothing new, nothing posted.";
      const base = { baseline, firstFor, fresh, firstRows, totalMatching: g.rows.length, statePath, teams, warnings, notes, deferred: sel.unlisted.length, sources: g.sources, closing, grouped: !!profile };
      const jsonCore = { by_tier: tierCounts(g.rows), baseline, new_count: fresh.length, first_check_for: firstFor, first_check_count: firstRows.length, total_matching: g.rows.length, sources_answered: g.answered, sources: g.sources, warnings, notes, new: fresh, first_check: firstRows, closing_in_7_days: closing };

      if (teamsError) {
        // Nothing is recorded: the same bids are reported again on the next run (cards already delivered may repeat).
        if (flags.json) stdout(JSON.stringify({ ...jsonCore, teams: "failed", state_saved: false }, null, 2) + "\n");
        else stdout(renderWatch({ ...base, stateSaved: false }));
        throw teamsError;
      }
      await saveState(statePath, state);
      if (flags.json) stdout(JSON.stringify({ ...jsonCore, ...(webhook ? { teams: wantPost ? "posted" : "skipped", teams_not_listed: sel.unlisted.length } : {}), state: statePath }, null, 2) + "\n");
      else stdout(renderWatch(base));
      return 0;
    }

    throw new UsageError(`unknown command ${safe(cmd)} (see --help)`);
  } catch (e) {
    if (e instanceof ProfileError) { stderr(`gov-bids: ${e.message}\n`); return 2; }
    if (e instanceof UsageError) { stderr(`gov-bids: ${e.message}\n`); return 2; }
    if (e instanceof EsbdError || e instanceof SamError || e instanceof BonfireError || e instanceof BeaconbidError || e instanceof HttpError || e instanceof StateError || e instanceof TeamsError) { stderr(`gov-bids: ${e.message}\n`); return 1; }
    stderr(`gov-bids: unexpected error: ${e && e.stack ? e.stack : e}\n`);
    return 1;
  }
}
