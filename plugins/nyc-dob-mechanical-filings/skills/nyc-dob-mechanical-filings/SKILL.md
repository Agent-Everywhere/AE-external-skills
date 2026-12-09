---
name: nyc-dob-mechanical-filings
description: >-
  Find early-stage NYC mechanical and HVAC projects from public NYC Department of Buildings (DOB) filings: new
  filings that mention PTAC, packaged terminal, water source heat pump, fan coil, heat pump, VRF or VRV, HVAC
  replacement or a mechanical upgrade, joined to the permit records so you can see which have plans approved, a work
  permit issued, a general contractor or a mechanical contractor on record. Run on command: the agent scans, then
  reviews every row (drops non-HVAC hits, judges open versus likely taken) before presenting a ranked list. Use when
  the user asks for NYC DOB mechanical filings, PTAC, fan coil or heat pump jobs in NYC, early-stage HVAC projects,
  or who is filing mechanical work in New York City before it is bought. NYC only, read-only, public data, no login.
  Runs the bundled `dob_scan.py` CLI.
---

# nyc-dob-mechanical-filings

> **Unofficial.** Not affiliated with or endorsed by the NYC Department of Buildings or the City of New York. The
> skill reads public NYC Open Data datasets through their public API, which may change without notice. It is
> read-only: it never logs in, files, contacts anyone or submits anything. **New York City only.**

**Stay inside this skill.** Use only the commands, pages and endpoints this skill documents. Do not probe, guess or test other endpoints, URLs or parameters on the same service, and do not raise the pace or volume beyond what is written here: that is how accounts get rate-limited or blocked. If the user needs something this skill does not cover, say so and suggest they ask Agent Everywhere, the publisher, instead of improvising.

**What it does.** Mechanical work in NYC is filed with the DOB months before equipment is bought. This skill pulls
recent mechanical filings whose description names the equipment the user sells (PTAC units, fan coils, heat pumps,
VRF and similar), looks up each job in the permit records, and ranks them by how early they are: filed and still in
plan review first, then plans approved with no permit, then permitted. Each row shows the address, borough, cost,
owner, the engineer or architect who filed, and the answers to the questions a seller asks: is it filed, are the plans
approved, is a work permit issued, is a general contractor named, is a mechanical contractor named, does the text
suggest the equipment is already chosen. It runs when the user asks. The raw scan is a broad net: **the agent reviews
every row before presenting anything** (see "Review the results").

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

## The stage model

Each row gets one `stage`, best opportunity first. Rows are sorted by stage, then by cost, largest first.

| Stage | Meaning |
|---|---|
| `filed_open` | Filed, still in review: no plan approval, no work permit, no contractor on record. Earliest and best. |
| `approved_no_permit` | Plans approved, no work permit yet. The owner is choosing who builds it. |
| `permitted_no_mech_contractor` | A work permit exists but no mechanical permittee is on record. A general contractor may be buying the equipment. |
| `permitted_contractor_named` | A mechanical permittee is on record. **Lower priority, not lost**: the contractor may not have bought the equipment yet, or may accept a substitution. Always flagged `verify`. |
| `completed`, `withdrawn` | Signed off, or withdrawn, revoked or denied. Hidden unless `--include-closed`. |

`verify` is true, with the reasons listed, when the contractor award or the equipment purchase cannot be determined
from the data: a contractor is named (procurement unknown), a permit exists without a mechanical permittee, the
description mentions "existing", "in kind", a model or capacity (the equipment may already be chosen), the only
mechanical permit is a Boiler Equipment one, a mechanical permit sits on another document of the same legacy job
(shown as `related_mechanical_contractor`, not counted as this filing's contractor), or the permit lookup failed. A named contractor never removes a row; it only lowers its rank and adds the flag.

Public owners are dropped by default (NYCHA, the School Construction Authority, CUNY, DCAS, city and state agencies,
the housing and hospital authorities, transit); `--include-public` keeps them.

## Commands

```sh
python3 "$DOB" scan --days 14                              # recent mechanical filings, ranked by stage
python3 "$DOB" scan --days 30 --borough manhattan,brooklyn --min-cost 50000 --json
python3 "$DOB" scan --days 14 --keywords "PTAC,fan coil,heat pump" --csv > rows.csv
python3 "$DOB" scan --days 14 --basis filed                # only jobs filed in the window
python3 "$DOB" new --state ./nyc-dob/seen.json             # only NEW filings and STATUS CHANGES since the last run
```

Default workflow: the user asks, you run `scan` (or `new`), then you **review every row** (next sections) and present
the reviewed, ranked list. Never hand back the raw scan output.

- `--days N` looks back N days (default 14 for `scan`, 7 for `new`). The default `--basis activity` includes jobs
  filed or whose status changed in the window, so a job that is still in plan review shows up; `--basis filed` keeps
  only jobs filed in the window.
- `--keywords` **replaces** the defaults (PTAC, packaged terminal, water source heat pump or WSHP, fan coil or FCU,
  heat pump, VRF or VRV, HVAC replacement, mechanical upgrade, heating or cooling alteration). Matching is on the job
  description, case-insensitive. Pass a comma list (`--keywords "PTAC,fan coil"`): a row matches if any term does and
  its `matched_terms` shows which. Multi-word terms also match when typed with a hyphen or no space ("fan-coil",
  "fancoil"). One run with the whole list is enough; no per-term passes are needed.
- `--borough` takes manhattan, bronx, brooklyn, queens, staten island (comma list). `--min-cost` drops rows whose
  known cost is lower; a row with no cost is kept.
- `--include-public`, `--include-closed`, `--no-permits` (faster, no contractor answers), `--limit N`, `--json`, `--csv`.
- `new` keeps a state file (default `~/.nyc-dob-mechanical-filings/seen.json`) of the jobs it has shown, with their
  last status and stage. **The first run has nothing to compare with**, so it reports everything as new and says so.
  Later runs report only jobs not seen before (`NEW`) and jobs whose status or stage changed (`STATUS_CHANGE`, with
  the previous status). `--dry-run` reports without updating the state file. Keep the state file: if it is deleted
  the next run is a first check again.
  - With `--limit N`, only the N rows shown are recorded; the rest are held back and reported on the next run.
  - The state file is **not** updated, and a warning says why, when a source was unavailable, a fetch hit
    `--max-rows` (the result is cut off: raise `--max-rows` or narrow `--days`/`--borough`), the permit lookup
    failed, or `--no-permits` was used, because stages computed from partial data would be wrong.
  - **Closed and withdrawn jobs are not reported.** They are hidden by default, so a job that moves to completed or
    withdrawn simply drops out of `new` rather than appearing as a status change. Use `--include-closed` if the user
    wants those transitions reported.
- A scan takes about a minute: the public API is slow and the CLI pages and retries politely (a short pause between
  requests, backoff on errors, a plain `nyc-dob-mechanical-filings/0.1` User-Agent). An optional free app token in the
  `NYC_OPEN_DATA_APP_TOKEN` environment variable raises the API's rate limit; it is not required.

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
3. **Rank and present.** Top opportunities first (`likely open`, then `possibly committed`, then `likely committed`;
   within a label, earlier stage then larger cost). For each row show: address and borough, cost (or "cost n/a"),
   stage, equipment matched, owner, engineer or architect (and firm), the label and the one-line reason. End with a
   short **"Needs a call to confirm"** list: the rows whose label turns on something only a call can settle (has the
   equipment been ordered, who is the contractor). Lead with the count and the stage split of the kept rows.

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
- A job number can have several filings (initial and later amendments); each filing is its own row.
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
