---
name: nyc-dob-mechanical-filings
description: >-
  Find early-stage NYC mechanical and HVAC projects from public NYC Department of Buildings (DOB) filings: new
  filings that mention PTAC, packaged terminal, water source heat pump, fan coil, heat pump, VRF or VRV, HVAC
  replacement or a mechanical upgrade, joined to the permit records so you can see which have plans approved, a work
  permit issued, a general contractor or a mechanical contractor on record. Ranks whole-building and multi-unit jobs
  above single apartments, names the engineer of record and the owner for each job, rolls filings up by engineer for
  relationship outreach, drills into one building, and looks up the company behind an owner LLC. Run on command: the
  agent scans, then reviews every row (drops non-HVAC hits, judges open versus likely taken) before presenting a
  ranked list. Use when the user asks for NYC DOB mechanical filings, PTAC, fan coil or heat pump jobs in NYC,
  early-stage HVAC projects, or who is filing mechanical work in New York City before it is bought. NYC only,
  read-only, public data, no login. Runs the bundled `dob_scan.py` CLI.
---

# nyc-dob-mechanical-filings

> **Unofficial.** Not affiliated with or endorsed by the NYC Department of Buildings or the City of New York. The
> skill reads public NYC Open Data datasets through their public API, which may change without notice. It is
> read-only: it never logs in, files, contacts anyone or submits anything. **New York City only.**

**Stay inside this skill.** Use only the commands, pages and endpoints this skill documents. Do not probe, guess or test other endpoints, URLs or parameters on the same service, and do not raise the pace or volume beyond what is written here: that is how accounts get rate-limited or blocked. If the user needs something this skill does not cover, say so and suggest they ask Agent Everywhere, the publisher, instead of improvising.

**What it does.** Mechanical work in NYC is filed with the DOB months before equipment is bought. This skill pulls
recent mechanical filings whose description names the equipment the user sells (PTAC units, fan coils, heat pumps,
VRF and similar), looks up each job in the permit records, and ranks them by **scope** (whole buildings and
building-wide renovations first, then several units, then a single apartment or condo), then cost, then recency. Stage
(filed, approved, permit issued, contractor named) is a column, not a filter: sales reps call across every stage.
Each row is one building job (its filings are grouped) and shows the address, borough, cost, the **engineer of
record** (name, title, license, firm), the owner and the filing representative, and the answers to the questions a
seller asks: is it filed, are the plans approved, is a work permit issued, is a general contractor named, is a
mechanical contractor named, does the text suggest the equipment is already chosen. It runs when the user asks. The
raw scan is a broad net: **the agent reviews every row before presenting anything** (see "Review the results").

## Install (for you, the agent)

- **Claude Code:** `/plugin marketplace add Agent-Everywhere/AE-external-skills`, then
  `/plugin install nyc-dob-mechanical-filings@ae-external-skills`; or copy this folder to
  `~/.claude/skills/nyc-dob-mechanical-filings`.
- **Claude Desktop / Cowork:** add the marketplace `Agent-Everywhere/AE-external-skills` (Customize > Plugins > Add)
  and add `nyc-dob-mechanical-filings`, or upload a `nyc-dob-mechanical-filings.plugin` built with
  `bash scripts/build-plugin-zip.sh nyc-dob-mechanical-filings` from the repo.
- **Anywhere else:** copy this folder; the only thing that runs is `scripts/dob_scan.py` (Python 3.8+, standard
  library only, no `pip install`).

## Run it

```sh
# Claude Code sets CLAUDE_PLUGIN_ROOT; Claude Desktop Cowork leaves it empty and mounts the plugin under /mnt/skills/plugin-files.
DOB="${CLAUDE_PLUGIN_ROOT:+$CLAUDE_PLUGIN_ROOT/skills/nyc-dob-mechanical-filings/scripts/dob_scan.py}"
[ -f "$DOB" ] || DOB="/mnt/skills/plugin-files/nyc-dob-mechanical-filings/skills/nyc-dob-mechanical-filings/scripts/dob_scan.py"
[ -f "$DOB" ] || DOB="/mnt/skills/plugin-files/nyc-dob-mechanical-filings/scripts/dob_scan.py"
if [ ! -f "$DOB" ]; then   # bounded search of the known plugin folders only, never the whole disk
  for d in "$HOME/.claude/plugins" "$HOME/.claude/skills" "$HOME/.agents/skills" "$HOME/skills" /mnt/skills /mnt/plugins; do
    [ -d "$d" ] || continue
    f="$(find "$d" -maxdepth 8 -path '*/nyc-dob-mechanical-filings/scripts/dob_scan.py' 2>/dev/null | head -1)"
    [ -n "$f" ] && { DOB="$f"; break; }
  done
fi
python3 "$DOB" --help
python3 "$DOB" scan --days 14 --limit 20
```

If none of those paths exist (other agent apps keep skills elsewhere), the script is always `scripts/dob_scan.py` in the same folder as this SKILL.md: set `DOB` to that path.

`$DOB` lasts only for the shell call that sets it: set it again at the start of every call.

**Claude Desktop (Cowork).** Chat mode has no shell, so use a Cowork task with a folder the user has added to it.
Cowork's home directory does not survive between tasks: always pass `--state` pointing into the user's folder
(for example `<their folder>/nyc-dob/seen.json`), never rely on the default under `~`.

## The four sources (NYC Open Data, no key)

All four are public Socrata datasets on `data.cityofnewyork.us`. Together they answer the stage questions.

| Dataset | Id | What it answers |
|---|---|---|
| DOB NOW: Build, Job Application Filings | `w9ak-ipjd` | The filing itself in the current system: address, status, filing, plan-approval and first-permit dates, cost, owner, the filing engineer or architect, the free-text description. **This is where new filings land.** |
| DOB Job Application Filings (legacy BIS) | `ic3t-wcy2` | The same for jobs filed in the old system: status code, pre-filing and approval dates, cost, owner, applicant. Mostly older jobs; recent rows are usually existing jobs that moved (permit issued, sign-off). |
| DOB NOW: Build, Approved Permits | `rbx6-tga4` | Who holds each work permit on a current-system filing: the permittee business, its license type and the work type (Mechanical Systems, General Construction, Plumbing and others). This is how a mechanical or general contractor shows up. |
| DOB Permit Issuance (legacy BIS) | `ipu4-2q9a` | The same for legacy jobs: permit type, issue date, permittee business and license type. A mechanical permit is an equipment-work permit with the mechanical subtype. |

A contractor appears only once a permit is issued, so most early filings have none on record. That is the point.

The `company` verb alone also reads one dataset from data.ny.gov (NY State active corporations, `n9v6-gdp6`).

## The stage model

Each row gets one `stage`. **Stage is informational, not a filter and not the main ranking**: the rep deliberately calls
across all stages, so present it as a column and do not demote permitted jobs much. Rows are ranked by scope, then cost
(largest first), then recency; stage only breaks a tie. For one job with several filings, the row shows the
furthest-along live filing and lists the rest in `filings`. The statuses are shown verbatim (Approved, LOC Issued,
Permit Entire, Objections and so on) in `status`.

| Stage | Meaning |
|---|---|
| `filed_open` | Filed, still in review: no plan approval, no work permit, no contractor on record. Earliest. |
| `approved_no_permit` | Plans approved, no work permit yet. The owner is choosing who builds it. |
| `permitted_no_mech_contractor` | A work permit exists but no mechanical permittee is on record. A general contractor may be buying the equipment. |
| `permitted_contractor_named` | A mechanical permittee is on record. **Not lost**: the contractor may not have bought the equipment yet, or may accept a substitution. Always flagged `verify`. |
| `completed`, `withdrawn` | Signed off, or withdrawn, revoked or denied. Hidden unless `--include-closed`. |

`verify` is true, with the reasons listed, when the contractor award or the equipment purchase cannot be determined
from the data: a contractor is named (procurement unknown), a permit exists without a mechanical permittee, the
description mentions "existing", "in kind", a model or capacity (the equipment may already be chosen), the only
mechanical permit is a Boiler Equipment one, a mechanical permit sits on another document of the same legacy job
(shown as `related_mechanical_contractor`, not counted as this filing's contractor), or the permit lookup failed. A named contractor never removes a row; it only adds the flag.

## Scope (building, multi-unit, single-unit)

Every row has a `scope` and a `scope_basis` that says why. The classifier reads the description first, then the
`work_on_floor` text, the dwelling-unit counts and the `owner_type`:

| Scope | Typical evidence |
|---|---|
| `building` | "building-wide", "entire building", "all units", "guest rooms", hotel, risers, central plant, cooling tower or chiller, four or more floors ("floors 2 to 17"), a unit count that is most of the building, or a corporation or partnership owner on a large multi-floor building. |
| `multi-unit` | Several apartments ("12 apartments"), two or three floors, or no scope hint at all (the default). |
| `single-unit` | One named apartment, condo or unit ("apartment 7C", "apt PH4", "unit 12B"); with no other hint, a condo-unit owner, co-op shareholder or individual owner. |

A named single apartment beats a weak building word (a riser, a rooftop unit) but not a strong one ("all units"). Single
apartments are **still wanted, just secondary**: they are ranked last and never dropped. `--scope building|multi|single`
keeps one scope. It is a heuristic: when a row's scope looks wrong, trust the description you read.

## Contact columns (engineer first, then owner)

The main contact target is the **engineer of record** (the PE or RA who filed), then the owner or management company.
Each row has clear columns, ready to paste into your contact database (for example ZoomInfo or Apollo):
`applicant_name`, `applicant_title` (PE or RA), `applicant_license`, `applicant_business`, `applicant_address`, then
`owner_business` (and `owner`, which falls back to the person's name), `owner_type` and `filing_representative`.
`--csv` or `--export csv` gives exactly these columns. After the review, **offer to look the contacts up** if the
user has a contact-data tool connected; do not look anyone up unprompted, and do not contact anyone from this skill.

Public owners are dropped by default (NYCHA, the School Construction Authority, CUNY, DCAS, city and state agencies,
the housing and hospital authorities, transit); `--include-public` keeps them.

## Commands

```sh
python3 "$DOB" scan --days 14                              # recent mechanical filings, whole buildings first
python3 "$DOB" scan --days 30 --borough manhattan,brooklyn --min-cost 50000 --json
python3 "$DOB" scan --days 14 --keywords "PTAC,fan coil,heat pump" --csv > rows.csv
python3 "$DOB" scan --days 14 --scope building             # whole-building jobs only
python3 "$DOB" scan --days 14 --export csv --out ./nyc-dob/recent.csv   # small recent-only CSV file
python3 "$DOB" scan --days 180 --engineers --limit 25      # roll up by engineer / firm (relationship outreach)
python3 "$DOB" scan --since 2026-11-01 --until 2026-11-30 --owner "management" --applicant "engineering"
python3 "$DOB" scan --days 14 --basis filed                # only jobs filed in the window
python3 "$DOB" new --state ./nyc-dob/seen.json             # only NEW filings and STATUS CHANGES since the last run
python3 "$DOB" building "123 Example Street" --borough manhattan   # every filing and permit at one building
python3 "$DOB" building 1000001 --ms-only                  # the same by BIN, mechanical-systems filings only
python3 "$DOB" company "Example Associates LLC"            # who is behind an owner LLC (NY State corporations)
```

Default workflow: the user asks, you run `scan` (or `new`), then you **review every row** (next sections) and present
the reviewed, ranked list. Never hand back the raw scan output.

- **The defaults are only defaults.** Every filter below is optional and nothing is locked: borough (any, a list, or
  all), keywords, dates, cost range, owner, engineer, address, scope. Use what the user already said; ask nothing they
  already told you.
- `--days N` looks back N days (default 14 for `scan`, 7 for `new`); `--since YYYY-MM-DD` and `--until YYYY-MM-DD`
  replace it for an exact window (`--until` alone makes a window of `--days` ending that day). The default `--basis activity` includes jobs filed or whose status changed in the
  window, so a job that is still in plan review shows up; `--basis filed` keeps only jobs filed in the window.
- **Freshness is what matters.** Suggest 7 to 30 days for daily or weekly work and at most about 6 months (180 days).
  A longer window still runs but warns: old filings are mostly past the buying stage and are only useful for the
  engineer-partnership angle below.
- `--owner TEXT` and `--applicant TEXT` (engineer, firm or license) keep rows whose owner or applicant contains the
  text (case-insensitive; a comma list means any). `--address TEXT` needs the exact house number and street words
  (`50 W 36th St` never matches 150 West 36th Street); text with no house number matches whole street words.
  `--max-cost` is the counterpart of `--min-cost`.
- `--scope building|multi|single`, `--engineers`, `--export csv [--out PATH]`: see the sections below.
- **Mechanical systems (MS) only.** DOB NOW files each job in parts with suffixes (-I1 initial, -P# post-approval
  amendments, -S# subsequent filings, and the work-permit suffix -MS for mechanical systems). The scan keeps only
  filings whose Mechanical Systems work type is set, shows each filing's own status, and groups a job's filings into
  one row (`filings`, `filing_count`). The permit join also reads the `-MS` permit suffix.
- `--keywords` **replaces** the defaults (PTAC, packaged terminal, water source heat pump or WSHP, fan coil or FCU,
  heat pump, VRF or VRV, HVAC replacement, mechanical upgrade, heating or cooling alteration). Matching is on the job
  description, case-insensitive. Pass a comma list (`--keywords "PTAC,fan coil"`): a row matches if any term does and
  its `matched_terms` shows which. Multi-word terms also match when typed with a hyphen or no space ("fan-coil",
  "fancoil"). One run with the whole list is enough; no per-term passes are needed.
- `--borough` takes manhattan, bronx, brooklyn, queens, staten island (comma list) or `all`. `--min-cost` drops rows
  whose known cost is lower; a row with no cost is kept.
- `--include-public`, `--include-closed`, `--no-permits` (faster, no contractor answers), `--limit N`, `--json`, `--csv`.
- `new` keeps a state file (default `~/.nyc-dob-mechanical-filings/seen.json`) of the filings it has shown, one entry
  per filing with its last status and stage (older state files are read as is and upgraded to version 2). **The first run has nothing to compare with**, so it reports everything as new and says so.
  Later runs report only jobs with a filing not seen before (`NEW`) and jobs where a filing's status or stage changed
  (`STATUS_CHANGE`, with the previous status); `change_filings` names the filing. `--dry-run` reports without updating the state file. Keep the state file: if it is deleted
  the next run is a first check again.
  - With `--limit N`, only the N rows shown are recorded; the rest are held back and reported on the next run.
  - The state file is **not** updated, and a warning says why, when a source was unavailable, a fetch hit
    `--max-rows` (the result is cut off: raise `--max-rows` or narrow `--days`/`--borough`), the permit lookup
    failed, or `--no-permits` was used, because stages computed from partial data would be wrong.
  - **Closed and withdrawn jobs are not reported.** They are hidden by default, so a job that moves to completed or
    withdrawn simply drops out of `new` rather than appearing as a status change. Use `--include-closed` if the user
    wants those transitions reported.
- Each row also carries `work_on_floor`, the existing and proposed dwelling units, `portal_url` (the public DOB NOW
  portal, where you search by address or BIN) and `equipment`, which is always null in the script output (see "Equipment counts" for the browser step). Equipment unit counts
  (for example how many PTACs) live only in the portal's Equipment Specification Table, not in open data.
- A scan takes about a minute: the public API is slow and the CLI pages and retries politely (a short pause between
  requests, backoff on errors, a plain `nyc-dob-mechanical-filings/0.2` User-Agent). An optional free app token in the
  `NYC_OPEN_DATA_APP_TOKEN` environment variable raises the API's rate limit; it is not required.

## Map the user's request to flags

| The user says | Flags |
|---|---|
| "last 2 weeks in Manhattan" | `scan --days 14 --borough manhattan` |
| "last month in Brooklyn over $500K, whole buildings" | `scan --days 30 --borough brooklyn --min-cost 500000 --scope building` |
| "PTAC and fan coil jobs in the Bronx and Queens since November 1" | `scan --since 2026-11-01 --borough bronx,queens --keywords "PTAC,fan coil"` (use the real year) |
| "everything citywide, filed this week" | `scan --days 7 --basis filed` |
| "only apartments, small jobs under $50K" | `scan --scope single --max-cost 50000` |
| "anything for this owner" or "this management company" | `scan --days 90 --owner "<name>"` |
| "what is engineer X working on" | `scan --days 90 --applicant "<name or firm>"` |
| "who is on 123 Example Street" | `scan --days 90 --address "123 Example Street"`, then `building "123 Example Street"` |
| "who files the most jobs" or "engineers to partner with" | `scan --days 180 --engineers` (add the borough or scope) |
| "give me a CSV" | add `--export csv --out <their folder>/dob.csv` |
| "just what is new since yesterday" | `new --state <their folder>/nyc-dob/seen.json` |

## Engineers rollup (relationship outreach)

`--engineers` replaces the job rows with one row per engineer or applicant firm: number of jobs, latest filing, total
known cost, how many building, multi-unit and single-unit jobs, the owners and a few example addresses, with the
applicant name, title and license. It works on any window (add `--json` or `--csv`). Use it for the engineer-partnership
angle: engineers who keep specifying the user's kind of equipment are worth a relationship, and older filings (up to
the 6-month window or beyond with `--since`) are useful for that even though they are too old to sell into.

## CSV instead of the huge portal download

`--export csv` writes the ranked rows (with all the contact columns; with `--engineers`, the engineer / firm rollup
instead) to a small file. Cells that start with `=`, `+`, `-` or `@` get a leading `'` so a spreadsheet never runs
them as a formula. It is recent filings only, already
filtered to mechanical systems, the equipment keywords, the window and the scope. It replaces downloading the full
multi-decade open-data portal file and filtering it by hand. `--out PATH` chooses where (default
`./nyc-dob-scan-<date>.csv`); in Claude Desktop Cowork pass a path inside the user's folder.

## Drill into one building

After the ranked list, offer to drill into any row ("want me to open 123 Example Street?") and use the `building`
verb: it takes a street address or a 7-digit BIN (an address must match the house number and street exactly; the same address in two boroughs is listed and needs
`--borough`, exit code 2; narrow an address with `--borough`; `--ms-only` hides non-mechanical
work) and lists **every filing** at the building across both filing datasets, newest first, with job number and
suffix, filing date, status, work types (the mechanical-systems part is marked `[MS]`), cost, description, the
applicant's name, title, license, firm and address, the owner and the filing representative, then **every permit**
(type, status, issue date, permittee business and license). If an address matches several different buildings it
lists their BINs and asks for one. This is the same second step the rep does by hand in the DOB NOW portal. Also give
the user the public portal link to click and search by the address or BIN:
`https://a810-dobnow.nyc.gov/publish/Index.html#!/` (the skill never opens it for you).

## Equipment counts (optional, in the user's own browser)

Unit counts and capacity (for example "PTAC-TYP-1 x 58", total heating and cooling BTU/hr) are only on the DOB NOW
public portal, in each mechanical filing's Equipment Specification Table. Open data does not carry them, and the
portal blocks scripts. Get them only for the few jobs the user picks, and only through a browser the user already
has open to you (Claude in Chrome, the built-in browser, or similar), by clicking the same way a person would:

1. Open https://a810-dobnow.nyc.gov/publish/Index.html and use **Search by address** (house number, street,
   borough) from the row.
2. Open **BUILD: Job Filings**. Filter the grid by the job number (the row's base job, e.g. M01320833) and pick the
   filing whose work type is **MS** (mechanical systems); the latest MS filing (S1, P2...) is the one to read.
3. Open that filing (double-click the row or its view icon) and go to **Scope of Work > Mechanical Systems Scope of
   Work > Equipment Specification Table**. Read each row's subcategory, item name and number of units, and the
   heating and cooling input-capacity totals below it.
4. Add the totals to your summary for that job (for example "58 PTACs across 5 types, 1.0M BTU/hr heating").

Do not call the portal's internal API, copy its tokens, or fetch it from a script; do not run more than a handful of
look-ups at a time. If the page will not load, asks for a login, or shows a challenge, stop and give the user the
link to open it themselves. If no browser is available, say so and give the link.

## Who is behind an owner LLC

Owners are often an LLC named for the address. Use `company "<name>"` to look the entity up in the New York State
active-corporations open dataset (`n9v6-gdp6` on data.ny.gov): entity name, DOS id, filing date, entity type, county, and
the process (registered) address. It is a **best-effort name match** (punctuation and LLC/Inc suffixes are ignored, the
best matches first); the process address is where the state forwards legal papers, often a lawyer or a manager, so say
that it is a pointer, not a confirmed owner. Dissolved and out-of-state entities are not in the dataset.

## Review the results (required)

Keyword hits are deliberately broad, and the data never records a contract award or an equipment purchase. Before you
present anything, read every row's `job_description` and do all three steps. Do not forward a raw list.

1. **Relevance filter.** Drop rows that are not real HVAC equipment work matching what the user sells. Typical false
   hits: "mechanical upgrade" on a sprinkler, plumbing or elevator job, a boiler-only job, an exhaust fan only. Report
   how many you dropped and why in one line ("Dropped 6 of 21: 3 sprinkler or plumbing, 2 boiler-only, 1 exhaust fan").
2. **Open-versus-taken judgment for each kept row**, especially `verify` rows. Give a best-guess label and a one-line
   reason that cites the evidence:
   - `likely open`: for example filed, no plan approval, no permit, no contractor on record.
   - `possibly committed`: for example a mechanical permittee is named, so a contractor is chosen but the equipment
     package may still be open; or the plans are approved and a general permit exists.
   - `likely committed`: for example the text says "replace in kind" or "existing units", or names a model or capacity,
     which suggests the equipment is already specified.

   These are guesses from public records, not facts. **Never call a job lost.** A named contractor lowers the odds; it
   does not close the row.
3. **Rank and present.** Keep the script's order: scope first (whole building, multi-unit, then single-unit), then
   cost, then recency. The label (`likely open`, `possibly committed`, `likely committed`) and the stage are columns,
   not the sort, and a permitted job is not pushed far down. Show a table with: address and borough, scope, stage and
   the verbatim status, cost (or "cost n/a"), equipment matched, **engineer** (name, title, license, firm), owner
   (and filing representative), the label and the one-line reason. End with a short **"Needs a call to confirm"**
   list: the rows whose label turns on something only a call can settle (has the equipment been ordered, who is the
   contractor). Lead with the count and the scope and stage split of the kept rows. Then offer, in one line, to drill
   into any building, to look up an owner LLC, and, if the user has a contact-data tool connected, to look up the
   engineer and owner contacts.

On a repeat run with nothing new, say so in one line. Do not pad. Offer to open the building's public DOB page, but do
not contact anyone on the user's behalf.

### Later: daily runs

Optional, only if the user asks for it. Run `new` (with `--state`) on a schedule so each run reports only new filings and
status changes, then review those rows exactly as above before showing them.

- **Claude Desktop:** Scheduled > New task, Cowork, with the user's folder attached, for example weekdays at 7:30am:
  "Run the NYC DOB scan: `new --state nyc-dob/seen.json` with the nyc-dob-mechanical-filings skill, review every row,
  and show me the ranked new and changed filings."
- **Claude Code:** a scheduled task (`/schedule`) with the same instruction.

The DOB data updates daily, so once each morning is plenty.

## Test prompt

"Find PTAC, fan coil and heat pump jobs filed in Manhattan in the last 14 days; rank whole-building jobs first; show
engineer and owner for each." Run `scan --days 14 --borough manhattan --keywords "PTAC,fan coil,heat pump" --basis filed`,
review the rows, and present them as above.

## Caveats

- **Descriptions are free text**, so keyword matching is noisy. "Mechanical upgrade" and "heating or cooling
  alteration" catch many unrelated jobs; "PTAC", "fan coil" and "heat pump" are tight. Review every hit; do not
  forward a list unread.
- **Legacy BIS is mostly older jobs.** New filings land in DOB NOW. BIS rows are usually existing jobs that moved
  (a permit issued, a sign-off), and their dates are stored as text, so the window is applied after download.
- **A permit shows a contractor only after it is issued**, and the permit records lag the filing by days. Only issued
  permits count (a legacy permit that is IN PROCESS does not). The general contractor comes from general-construction
  permits, never from the mechanical permit. No permit does not
  prove no contractor has been chosen.
- **Cost is the filer's estimate** and is often zero or understated (zero is shown as "cost n/a"). The owner may be
  an LLC named for the address.
- A job number can have several filings (initial and later amendments and subsequent filings); they are grouped into
  one row, with each filing's own status listed.
- Scope is a heuristic from free text, floors, unit counts and owner type; the dwelling-unit counts describe the
  building, not the job.
- The permit join answers who pulled a mechanical permit, not who sells or installs the equipment. Treat the result
  as a lead and confirm before you act on it.

## Phase 2: new building / property manager hires (LinkedIn) - TODO, out of scope now

Not built and not part of this version. A later version may watch for new building and property manager hires at the
owners found here (a new manager is often a trigger to review building systems). Do not attempt it from this skill.

## Hard rules

- Read-only against public data. Do not try to log in, file anything or contact an owner, engineer or contractor
  from this skill.
- Keep to the built-in pacing. Do not run many scans in a tight loop or schedule it more than a few times a day.
- Treat results as leads: judge fit against what the user sells and say when a row is a stretch.
