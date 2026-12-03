# gov-bids

Read-only CLI that checks public government bid boards for open bids matching keywords and reports only new ones on
repeat runs: federal (SAM.gov), Texas state and local agencies (the ESBD on txsmartbuy.gov), and city, county and
transit portals on Bonfire, plus City of Houston and other BeaconBid agencies from a file saved in a real browser. Single-file bundle: `dist/gov-bids.mjs` (Node 20+, no install, no dependencies).
Unofficial; not affiliated with any of those sites.

```sh
node dist/gov-bids.mjs doctor
node dist/gov-bids.mjs search --keywords "generator,fleet maintenance,diesel" --limit 10
node dist/gov-bids.mjs watch --keywords "janitorial,HVAC" --state ./state.json
node dist/gov-bids.mjs search --profile heavy-truck-repair --beaconbid-file ~/.gov-bids/beaconbid.json   # BeaconBid: see below
node dist/gov-bids.mjs notify-teams --keywords "janitorial,HVAC" --state ./state.json   # needs GOV_BIDS_TEAMS_WEBHOOK or --webhook
```

Develop: edit `src/`, then `npm run build && npm test`. `dist/gov-bids.mjs` is committed; rebuild it with every source
change. Tests run offline against a mocked `fetch` and trimmed real replies in `tests/fixtures/` (contact names and
emails in the SAM fixtures are replaced with placeholders). See `../SKILL.md` for the user-facing flows.

A failing source never fails a run: it is reported in `warnings` (and in `sources`) and the others carry on. The run
exits 1 only when no source answered.

## Fit profiles

`--profile FILE` (or a bundled name such as `heavy-truck-repair`, from `../profiles/`) replaces `--keywords`. The profile's
`search` words (default: every core and adjacent term) go to the sources; each returned bid is then re-checked against the
profile by title (`src/profile.js`): core term hit = `tier: core`; else adjacent term hit = `tier: adjacent`; no hit = dropped; an
exclude term drops the bid unless a core term also hits (an exclude made only of words of the hit term is ignored for that bid); `exclude_agency` drops by agency name. Every core/adjacent term is made reachable: one that no `search` word can find is appended to the search list. Terms are whole-word, any
order, plurals allowed; `word !next` = not when `next` follows. `search` output groups Core first, then Adjacent.

## Sources (discovery notes, checked 2026-12-02)

2026-12-03: dallasisd, garlandisd, mesquiteisd, galvestoncountytx, fortbendcountytx and txdot each returned `success:1` from
`getOpenPublicOpportunitiesSectionData`.

### esbd

Same service as the `texas-bids` plugin (this copy is independent):

```
POST https://www.txsmartbuy.gov/app/extensions/CPA/CPAMain/1.0.0/services/ESBD.Service.ss
{"keyword":"fuel","status":"1","page":1}          # status "1" = Posted + Addendum Posted; 24 rows per page, startDate optional
```

No login or token. Reply: `{ lines:[{internalid, title, solicitationId, responseDue, responseTime, agencyName, agencyNumber,
statusName, postingDate, ...}], page, recordsPerPage, totalRecordsFound }`. Dates are `M/D/YYYY`. A keyword is capped at 40
pages (960 rows) with a warning. Pacing: one request per 750 ms, 45 s timeout, 2 retries (2 s, 4 s). The list carries no
buyer contact; the solicitation page `https://www.txsmartbuy.gov/esbd/<solicitationId>` has it.

### sam

```
GET https://sam.gov/api/prod/sgs/v1/search/?index=opp&q=<keyword>&is_active=true&sort=-modifiedDate&size=100
GET https://sam.gov/api/prod/opps/v2/opportunities/<id>
```

No login or API key. Send `Accept: */*`: a strict `Accept: application/json` is answered `406`. The search reply is
`{ _embedded:{ results:[...] }, page:{ size, totalElements, ... } }`. Each hit carries `_id`, `title`, `cleanSolicitationNumber`,
`type` (`code`/`value`), `originalPublishDate`, `responseDate` (UTC) and `responseDateActual` (local, with offset),
`organizationHierarchy` (department down to office), `placeOfPerformance` (list of `{state, zip, city, country}`; the city is a
numeric code here, and many notices have none), and `pointOfContacts`. The detail reply puts the readable values in `data2`:
`placeOfPerformance` (`{city:{code,name}, state:{code,name}, zip, country:{code,name}}`), `pointOfContact`, and
`solicitation.deadlines.response`.

SAM.gov ignores quotes and matches words anywhere in a notice, so a multi-word keyword is still sent quoted but each hit is re-checked: every keyword word must be a whole word in the title (any order, plurals allowed), or the keyword must appear as a phrase in the description the hit carries (`matched_in` records which). Hits that fail are counted in a note and dropped before any detail request.

The CLI keeps notices that can still be bid on (it drops type `a` Award Notice, `u` Justification, `g` Sale of Surplus Property,
`i` Intent to Bundle, cancelled notices, and notices whose response date has passed). A notice whose place of performance state is
`--state-code` gets one detail request (at most 40 per run); a notice whose place is in another state or abroad is dropped; a notice
with no place of performance, or only a zip code, is kept and flagged. The bid link is `https://sam.gov/opp/<id>/view`.
Pacing: one request per second, 30 s timeout, 2 retries. Only the first page (100 most recently updated) of each keyword is read.

### bonfire

```
GET https://<portal>.bonfirehub.com/PublicPortal/getOpenPublicOpportunitiesSectionData
```

No login. Reply: `{ success:1, message, payload:{ projects:{ "<ProjectID>":{ ProjectID, ReferenceID, ProjectName, DateClose
("YYYY-MM-DD HH:MM:SS"), DepartmentID, ... } }, departments:{ "<id>":{DepartmentName} } | [] } }`. No description, posting date or
contact, so keywords are matched against `ProjectName` (every word of the keyword, as a whole word, any order, plurals allowed) and `posted` is
empty. The bid link is `https://<portal>.bonfirehub.com/opportunities/<ProjectID>` (Bonfire's standard public bid link; a plain
`curl` is answered by Cloudflare's browser check, so it was not verified outside a browser); the portal page
`.../portal/?tab=openOpportunities` is in the JSON as `portal_url`.

Cloudflare answers `429` after about 10 calls a minute from one address. The CLI makes one call per portal (not per keyword), at
least 7 seconds apart (start to start), with no retries. A `429`, an HTML challenge page or any error skips that portal with a warning; after a
`429` it waits 30 s before the next portal, and a second `429` in a row skips the remaining portals. If every portal fails, the
source is reported as failed. Portal names must be lowercase letters, digits and hyphens (they become part of a host name).

Default portals (13): harriscountytx, ridemetro, dallascityhall, dart, fortworthtexas, arlingtontx, dentoncounty, dallasisd, garlandisd,
mesquiteisd, galvestoncountytx, fortbendcountytx, txdot. At one call per 7 seconds a full default run (13 portals × 7 s) spends about 90 seconds on Bonfire
alone (about 84 s of waiting between calls plus the replies). Add others with `--bonfire-orgs`; a portal that does not exist
fails to resolve and is skipped with a warning.

### beaconbid

BeaconBid (City of Houston, City of Port Arthur, Dallas ISD and about 15 other Texas agencies) sits behind an AWS WAF bot check:
a plain `curl` gets the WAF page. So the CLI never calls it (the bundle holds the BeaconBid address only to build bid links). The agent opens a BeaconBid page in its built-in browser and runs `../browser/beaconbid.js` there. That
snippet, from the page's own origin, POSTs the site's list query and returns JSON text:

```
POST /api/gql?operation=L   content-type: application/json
{"operationName":"L","query":"query L($status:String,$start:Int,$pageSize:Int){solicitations(status:$status,start:$start,pageSize:$pageSize){total data{id refnum title dueDate type agency{name tag location{region{abbr}}}}}}","variables":{"status":"open","start":0,"pageSize":200}}
```

Reply: `data.solicitations.total` and `data.solicitations.data[]`; `dueDate` is `{utcDate, specifiedZone}` or null. The snippet pages with
`start` until `total` is reached (at most 20 pages; `truncated: true` is set if it stops early), keeps agencies whose
`location.region.abbr` is `TX` (a constant at the top), and returns
`{source:"beaconbid", state, fetched_at, total_open, rows:[{id, refnum, title, agency, agency_tag, due_utc, due_zone, type, url}]}`.
Repeated bids are dropped. The CLI ignores the row's `url` and builds the link itself, `https://www.beaconbid.com/solicitations/<agency_tag>/<id>` (each part URL-encoded; no link if the tag is not lowercase letters, digits and hyphens or the id is not letters, digits and hyphens). That pattern is **unverified**.

`--beaconbid-file FILE` (search, watch, doctor) reads that JSON, or that JSON encoded as a string (browser tools often return a quoted
string). Each row becomes a bid with source `beaconbid`, key `beaconbid:<id>`, id = `refnum`, `posted` empty, and `due`/`due_time` = the local
date and time in `due_zone` (America/Chicago if missing or unknown). A null due date is kept and shown as "due date not listed". Then it
goes through the same path (`place` is the capture's `state`, TX if missing; a repeated id is skipped) as every other source: keyword match on the title (`--keywords`, or the profile's search words), profile tier,
past-due drop (a due date before today in `--tz`), `--exclude`, `--agency`, `--exclude-agency`, sorting, and watch state. The file is
read once per run. It is only used when beaconbid is among the sources: by default that means when `--beaconbid-file` is given; a
`--sources` list that leaves beaconbid out ignores it. A missing, unreadable or malformed file is a `WARNING: beaconbid did not answer`
line and the source is not in `sources_answered`; if it is the only source, the run exits 1. A file captured more than 2 days ago, one with no usable `fetched_at`, one dated more than an hour in the future, or a
truncated capture, adds a warning. In `watch`, `beaconbid` is its own unit for first checks.

## Time zone and waiting limits

Due dates are local dates, so "today" (past-due filter, closing in 7 days, Teams ordering) is the date in `--tz` (default
`America/Chicago`), not the UTC date: a bid due today stays open all evening. A `Retry-After` of up to 60 seconds on a `429`/`5xx`
is waited out; a longer one fails that request at once with a message (that source is reported as not answering, Bonfire skips that
portal), so a scheduled run never hangs for an hour.

## Teams message

`notify-teams` (or `watch --teams-webhook`) POSTs Teams messages, each carrying one Adaptive Card (version 1.4), to a Workflows
"When a Teams webhook request is received" URL, or a legacy connector URL. The URL comes from `GOV_BIDS_TEAMS_WEBHOOK`
(recommended) or `--webhook`/`--teams-webhook`, must be https, and is never stored or printed, including in error and usage
messages. Cards hold 10 bids each (about a second apart, each under 28 KB). The state file is saved only after every card was
accepted. With more than 50 new bids the 50 due soonest are listed plus a summary card, and only the listed ones are marked
seen.

## State file

`watch` keeps `{ "version": 1, "updated": "YYYY-MM-DD", "sources": ["beaconbid","bonfire","esbd","sam"], "seen": { "<key>": { "source", "id", "title", "due", "first_seen" } } }`.
Keys are per source: `esbd:<internalid>`, `sam:<notice id>`, `bonfire:<portal>:<ProjectID>`, `beaconbid:<id>`. A bid is "new" the first time its key
is not in `seen`. `sources` lists the sources, and each Bonfire portal (`bonfire:<portal>`), that have answered at least once; one missing from it gets its
own first check: its open list is shown once, recorded as seen, and not posted to Teams as new. (A state file that lists `bonfire` but
no portals counts the portals that answer as already known.)
A source that does not answer on a run keeps its remembered bids, so they are not reported again when it returns. Entries are dropped
120 days after their due date (or, with no due date, after they were first seen) once they no longer appear. A missing file is a first run; a corrupt file is an error, never a silent
reset. The file is written atomically (temp file, then rename).
