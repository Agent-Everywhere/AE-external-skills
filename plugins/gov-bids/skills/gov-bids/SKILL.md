---
name: gov-bids
description: >-
  Check public government bid boards for open bids that match the user's keywords, and report only the NEW ones on
  repeat runs, as a daily alert in Claude and optionally in a Microsoft Teams channel. Covers federal bids (SAM.gov),
  Texas state and many local agencies (the Texas ESBD on txsmartbuy.gov), and cities, counties and transit agencies on
  Bonfire portals, plus the City of Houston and other agencies on BeaconBid (that one needs the built-in browser).
  Use when the user wants to find government bids to respond to, watch federal, Texas state, city or
  county bids for what they sell, get a daily "new government bids" alert, or post new bids to Teams. Read-only,
  public data, no login. Runs the bundled `gov-bids` CLI.
---

# gov-bids

> **Unofficial.** Not affiliated with or endorsed by SAM.gov, the General Services Administration, the State of Texas
> or its Comptroller, Bonfire, or BeaconBid. `gov-bids` reads the public search data that those sites' own web pages use, which
> may change without notice. It is read-only: it never logs in, registers, follows a solicitation, or submits
> anything. It covers only the sources listed below; other bid portals are not covered (see "What it does not
> cover").

**Stay inside this skill.** Use only the commands, pages and endpoints this skill documents. Do not probe, guess or test other endpoints, URLs or parameters on the same service, and do not raise the pace or volume beyond what is written here: that is how accounts get rate-limited or blocked. If the user needs something this skill does not cover, say so and suggest they ask Agent Everywhere, the publisher, instead of improvising.

**What it is.** Government buyers post their open bids (solicitations: RFPs, RFQs, bids) on public boards. This skill
searches four of them for the user's keywords:

- **sam** - federal opportunities on SAM.gov, narrowed to the state where the work happens (Texas by default). Each
  kept bid shows its place of performance and the buyer's name, email and phone.
- **esbd** - the Texas ESBD: Texas state agencies plus many cities, counties, school districts and colleges that post
  there.
- **bonfire** - cities, counties, school districts and transit agencies that run a Bonfire portal (by default Harris
  County, METRO Houston, City of Dallas, DART, City of Fort Worth, City of Arlington, Denton County, Dallas ISD, Garland
  ISD, Mesquite ISD, Galveston County, Fort Bend County and TxDOT).
- **beaconbid** - the City of Houston, City of Port Arthur, Dallas ISD and about 15 other Texas agencies that post on
  BeaconBid. BeaconBid blocks scripts, so this one needs the built-in browser (see "City of Houston and other BeaconBid
  agencies" below). The other three need no browser.

It lists what is open (source, agency, title, solicitation number, posted date, due date, link, place of performance
and buyer contact when the source gives them) and, run again each day, reports only what is new since the last check,
plus a reminder block of everything closing in the next 7 days. The user gets a short list to decide on; the skill
does not bid or contact anyone.

## Install (for you, the agent)

- **Claude Code:** `/plugin marketplace add Agent-Everywhere/AE-external-skills`, then
  `/plugin install gov-bids@ae-external-skills`; or copy this folder to `~/.claude/skills/gov-bids`.
- **Claude Desktop / Cowork:** add the marketplace `Agent-Everywhere/AE-external-skills` (Customize > Plugins > Add)
  and add `gov-bids`, or upload a `gov-bids.plugin` built with `bash scripts/build-plugin-zip.sh gov-bids` from the
  repo.
- **Anywhere else:** copy this folder; the only thing that runs is `cli/dist/gov-bids.mjs` (Node 20+, no
  `npm install`, no dependencies).

## Run it

```sh
# Claude Code sets CLAUDE_PLUGIN_ROOT; Claude Desktop Cowork leaves it empty and mounts the plugin under /mnt/skills/plugin-files.
GB="${CLAUDE_PLUGIN_ROOT:+$CLAUDE_PLUGIN_ROOT/skills/gov-bids/cli/dist/gov-bids.mjs}"
[ -f "$GB" ] || GB="/mnt/skills/plugin-files/gov-bids/skills/gov-bids/cli/dist/gov-bids.mjs"
[ -f "$GB" ] || GB="/mnt/skills/plugin-files/gov-bids/cli/dist/gov-bids.mjs"
if [ ! -f "$GB" ]; then   # bounded search of the known plugin folders only, never the whole disk
  for d in "$HOME/.claude/plugins" "$HOME/.claude/skills" /mnt/skills /mnt/plugins; do
    [ -d "$d" ] || continue
    f="$(find "$d" -maxdepth 8 -path '*/gov-bids/cli/dist/gov-bids.mjs' 2>/dev/null | head -1)"
    [ -n "$f" ] && { GB="$f"; break; }
  done
fi
node "$GB" doctor        # confirms each source answers
node "$GB" --help
```

`$GB` lasts only for the shell call that sets it: set it again at the start of every call.

**Claude Desktop (Cowork).** Chat mode has no shell, so use a Cowork task with a folder the user has added to it.
Cowork's home directory does not survive between tasks: always pass `--state` pointing into the user's folder
(for example `<their folder>/gov-bids/state.json`), never rely on the default under `~`.

## Setup (ask the user once, in one short message)

1. **What do you sell?** One sentence, in their words. This is how you judge fit later.
2. **5 to 10 keywords** a bid for them would contain. Think about how an agency would word it, not how the user
   would. Offer to suggest a list from their sentence and let them edit it. Each keyword is searched on its own and a
   bid matches if it matches **any** keyword. Prefer single words and short phrases. (A worked example is below.)
3. **Where do they work?** The state for federal bids (default `TX`, two-letter code), and whether they want the
   default Texas city, county and transit portals or others (see `--bonfire-orgs` below).
4. **Words that rule a bid out** (optional): for example `software` when a keyword like "support" pulls in IT bids.
5. **Agencies to include or exclude** (optional), matched by a piece of the agency name.
6. **A fit profile (recommended) instead of a plain keyword list.** A profile sorts every bid into a tier (see "Fit
   profiles" below). Use the bundled `heavy-truck-repair` profile if it fits, or write one with the user from their
   answers to questions 1 and 2.

Test the keywords with a search before saving them anywhere (next section). If a keyword returns zero or hundreds,
change it with the user.

### Fit profiles (`--profile`)

A profile is a small JSON file with four lists, written in the words an agency would use in a bid title:

```json
{ "name": "my-shop",
  "core": ["truck repair", "fleet maintenance", "diesel engine repair"],
  "adjacent": ["towing", "generator maintenance", "tire service"],
  "exclude": ["software", "generator installation", "retirement"],
  "exclude_agency": ["retirement"] }
```

- **core**: the user's own work. Alert immediately.
- **adjacent**: related work worth a look, but the user may need a partner or subcontractor, or should confirm they can
  do it. Shown under "Adjacent (partner/sub or confirm capability)".
- **exclude**: words that rule a bid out. A bid whose title hits one of these is dropped, unless its title also hits a
  core term. `exclude_agency` drops agencies whose name contains the text.
- A bid whose title hits no core or adjacent term is dropped. Every kept bid carries `tier` (`core` or `adjacent`) and
  `matched` (which terms hit).
- **Term rules.** A term of several words matches when every word is in the title as a whole word, in any order
  (`truck repair` matches "Repair of trucks"). `tire` does not match "retirement"; `bus` does not match "business".
  Writing `!line` after a word means "not when that word comes right after", so `transmission !line !tower` matches
  "transmission rebuild" but not "transmission line". An optional `"search": [...]` list sets the broad words sent to the
  bid boards (default: all core and adjacent terms). Whatever the list holds, every core and adjacent term is made
  reachable: a term that no search word can find is added to the search list, so a term can never silently match nothing.
  An exclude term that is made only of words of the term that found the bid (exclude `upfit` next to adjacent
  `body upfit repair`) is ignored for that bid. Make excludes specific (`vehicle rental`, `paint only`), because an
  exclude drops a bid unless a core term also hits.

```sh
PROFILE="$(dirname "$GB")/../../profiles/heavy-truck-repair.json"   # bundled profile (a bare name also works: --profile heavy-truck-repair)
node "$GB" search --profile "$PROFILE" --limit 0
node "$GB" watch --profile ./gov-bids/my-profile.json --state ./gov-bids/state.json
```

`--profile` works with `search` and `watch` and replaces `--keywords`; any `--keywords` given too are added as core
terms. Without a profile, `--keywords` still works and every bid is core. Present Core first, then Adjacent, and for
each adjacent bid say plainly what the user would have to confirm or whom they could team up with.

### Worked example: heavy-truck repair shop (keywords only)

A shop that repairs heavy trucks and diesel equipment, with mobile service in the Houston, Beaumont and Dallas-Fort
Worth areas, might use:

```sh
node "$GB" search --keywords "fleet maintenance,vehicle repair,truck repair,heavy equipment repair,diesel,transmission,generator maintenance,preventive maintenance,towing" --exclude "software" --hide-unknown-location
```

Keywords like `diesel` and `preventive maintenance` also match parts buys and building maintenance, so expect some
noise: read the title and agency, and tighten the keywords or add `--exclude` words (for example `software,janitorial`)
together with the user. The bundled `heavy-truck-repair` profile is this example turned into tiers: it treats truck,
fleet, bus, diesel, transmission and mobile-repair work as core; towing, tires, heavy equipment, hydraulics and
generator maintenance as adjacent; and drops generator installation, switchgear, electrical, vehicle purchases,
software and similar noise. The examples are only an illustration: always build the real list from what the user sells.

## Check for open bids

**Every search and every watch: do the BeaconBid browser step first** (next section) when you have a built-in browser, and
add `--beaconbid-file` to the command. Without a browser, run the command without it and tell the user that City of
Houston and the other BeaconBid agencies were not checked.

```sh
node "$GB" search --keywords "janitorial,custodial,HVAC" --limit 20
node "$GB" search --keywords "fuel,diesel" --since 2026-11-01 --exclude "software" --json
node "$GB" search --keywords "generator" --sources sam --state-code LA
node "$GB" search --keywords "janitorial" --agency "city of,county" --exclude-agency "department of"
```

Each result shows the source (`esbd`, `sam`, `bonfire` or `beaconbid`), title, agency, solicitation number, posted date, due date
(and time where known), status or notice type, the link, the place of performance and the buyer contact when the
source gives them, and which keywords matched. The line `Sources: ...` (and `sources_answered` in `--json`) says which
sources answered. `--limit 0` shows everything; the default is 50.

- **Federal (sam).** Only bids whose place of performance is in `--state-code` (default TX) are kept. A federal bid
  that states no place of performance, or only a zip code, is kept and flagged `location not stated` or
  `state not stated`; many of these are parts purchases from the Defense Logistics Agency that rarely fit a local
  shop. Add `--hide-unknown-location` to drop them. SAM.gov's own search is loose, so a federal bid is kept only if every word of the keyword is in its title (or the keyword as a phrase is in its description); the `matched:` line shows which. Each keyword checks the 100 most recently updated federal notices
  that match it; a note says when more exist (the daily `watch` always sees the newest ones).
- **Texas (esbd).** Lists open Texas state and local bids; the ESBD page has the documents, contacts and
  requirements.
- **Bonfire.** The portals publish only the project name, reference number and close date, so keywords are matched
  against the project name (every word of a keyword must appear), there is no posted date or contact, and `--since`
  does not narrow it. The link goes to the bid on the agency's own portal; open it in a browser. The close time is
  the portal's stored time: confirm it on the portal. Change which portals are checked with
  `--bonfire-orgs "harriscountytx,ridemetro"` (the part of the portal address before `.bonfirehub.com`).

- **BeaconBid.** Read from the file you saved in the browser step. Keywords are matched against the title only. There is
  no posted date. The bid link is built from the agency and bid number and is unverified, so tell the user to open it
  and check it. Bids already past due are dropped; a bid with no due date is kept and shows "due date not listed". The
  CLI never contacts BeaconBid itself.

Present the list with the due date prominent and the link on each row. Then help the user decide: read the title and
agency against what they sell, flag the ones that are clearly relevant, and say which are due soonest. Open the link
or tell the user to open it for the full documents; the CLI deliberately does not download them.

If a source fails, the run goes on with the others and prints a `WARNING` line saying which one did not answer. Tell
the user plainly which source was missing and that the next run will check it again.

## City of Houston and other BeaconBid agencies (needs the built-in browser)

BeaconBid has a bot check, so the CLI cannot read it. Your built-in browser can. Do these steps on every `search` and
`watch`, as long as you have a built-in browser:

1. Open `https://www.beaconbid.com/solicitations/city-of-houston/open` in your built-in browser. Wait for the list to
   show.
2. Run the contents of `browser/beaconbid.js` (in this skill's folder, next to `cli/`) with the browser's JavaScript
   tool. Do **not** click through the site, open other pages, or change the snippet. It asks BeaconBid's own list for
   every open Texas bid and returns JSON text.
3. Save exactly what it returned to a file, for example `~/.gov-bids/beaconbid.json` (in Cowork, a path inside the user's
   folder). A quoted string is fine: the CLI accepts it.
4. Run the CLI with `--beaconbid-file`:

```sh
node "$GB" search --profile heavy-truck-repair --beaconbid-file ~/.gov-bids/beaconbid.json
node "$GB" watch --profile ./gov-bids/my-profile.json --state ./gov-bids/state.json --beaconbid-file ./gov-bids/beaconbid.json
```

The snippet is at `"$(dirname "$GB")/../../browser/beaconbid.js"`. Capture a fresh file every time: an old file shows old
bids, and the CLI warns when the file is more than 2 days old.

**If you have no browser** (for example a plain Cowork task), skip this step, run the CLI without `--beaconbid-file`, and
say plainly: "City of Houston and the other BeaconBid agencies were not checked." Do not try `curl` or another way
around the bot check.

If the snippet fails (for example an HTTP 403 or "no solicitation list"), reload the BeaconBid page, wait for the list,
and try once more. If it still fails, skip BeaconBid and say so. If the CLI warns that the BeaconBid file could not be
read, `beaconbid` is missing from `Sources:` and the rest of the run is still good; tell the user.

In `watch`, BeaconBid gets its own first check: the first time a file is read, its whole open list is shown once under
"First check for beaconbid" and is not posted to Teams as new. After that only new bids are reported. A run that skips
the BeaconBid step keeps what it already remembers, so the bids are not reported again when the step comes back.

## Daily "new bids" alert

`watch` runs the same search and prints only bids it has not reported before, then remembers them in a state file.
Each source is remembered separately.

```sh
node "$GB" watch --keywords "janitorial,custodial,HVAC" --state ./gov-bids/state.json
```

- **The first run has nothing to compare with**, so it reports everything currently open as new and says so
  ("First check ..."). Tell the user that this first list is the whole current picture, and that from the next run
  on only genuinely new bids appear. A source that was down on that day, or that is added later, gets its own first
  check ("First check for sam ..."). The same goes for a single Bonfire portal that was skipped or rate limited
  earlier, or is added later with `--bonfire-orgs`: its whole open list is shown once under "First check: already
  open at Bonfire portal NAME" and is NOT posted to Teams as new.
- After an upgrade that adds portals, the first run lists each new portal's open bids under "First check" and does not post them to Teams.
- **Every later run** lists only new ones, or says "0 new bids". Say plainly when there is nothing new; do not pad it.
- **Closing in the next 7 days** is printed on every run: all matching open bids (new or already reported) due within
  7 days, soonest first, as a reminder. Mention it even when nothing is new.
- A bid that gets an addendum is not reported again; only a new bid is.
- Changing the keywords is fine: bids that match a new keyword show up as new on the next run.
- Keep the state file. If it is deleted the next run is a first check again.
- Add `--json` for machine-readable output (`new_count`, `new`, `first_check_for`, `first_check`, `closing_in_7_days`,
  `total_matching`, `baseline`, `sources`, `warnings`).
- `watch` exits with an error, and saves nothing, if **no** source answered (it also does so when a Teams post fails or the state file cannot be written).
- "Today" for past-due, closing-in-7-days and Teams ordering is the local date in `--tz` (default `America/Chicago`),
  because due dates are local dates; a bid due today still counts as open in the evening.

### Make it a daily check

Set up a scheduled task in the user's Claude that runs the `watch` command every morning and shows the result.

- **Claude Desktop:** Scheduled > New task, Cowork, with the user's folder attached, for example weekdays at
  7:30am: "Run the government bids check: `watch --keywords "<their keywords>" --state gov-bids/state.json` using the
  gov-bids skill, and show me the new bids with a line on why each one fits what I sell, then the bids closing in the
  next 7 days."
- **Claude Code:** a scheduled task (`/schedule`) with the same instruction, or cron running
  `node <skill-dir>/cli/dist/gov-bids.mjs watch --keywords "..." --state ~/.gov-bids/state.json`.

BeaconBid needs the built-in browser, so a scheduled task can include it only if the task has one. If it does not, say the
BeaconBid agencies were not checked.

Write the user's real keywords and state path into the task so it does not need to ask again. The boards are updated
through the day, so once each morning is plenty. A run takes a minute and a half or so because the 13 default Bonfire
portals are checked one every 7 seconds (13 × 7 s ≈ 90 s for Bonfire).

## What it does not cover

Some government buyers post bids only on portals this skill does not read. Tell the user so, and suggest they register
for **email alerts** on those portals themselves (it is free): **OpenGov**, **IonWave** and **BidNet**. Do not try to
search them, log in to them, or work around them. **BeaconBid** (the City of Houston and others) is covered, but only
through the browser step above; when you could not do that step, suggest BeaconBid's own email alerts for that run. A Bonfire
portal that is not in the default list can be added with `--bonfire-orgs`.

## Optional: also post new bids to Microsoft Teams

The same check can post a short card to a Teams channel, only when there is something new. This needs a webhook
URL that the **user creates in Teams**; you cannot make one for them.

1. In Teams, open the channel, click the **...** next to its name, choose **Workflows**, and pick the template
   **Post to a channel when a webhook request is received**.
2. Name it (for example "Government bids"), confirm the team and channel, and finish. Teams shows a URL.
3. Copy that URL. It is a secret: anyone with it can post in the channel. Treat it like a password.
4. Give it to the CLI through the environment variable, which is the recommended way:
   `export GOV_BIDS_TEAMS_WEBHOOK="<the URL>"` in the scheduled task's environment. The `--webhook` /
   `--teams-webhook` flags also work, but a flag value is visible in shell history and in the process list, so
   avoid them for anything but a quick test. Never write the URL into the repo, a skill file, a note, a chat
   message or a log. The CLI never prints it, including in error messages.

Test it first, then run the real thing:

```sh
node "$GB" notify-teams --test                        # posts one short test message (URL from the environment)
node "$GB" notify-teams --keywords "janitorial,HVAC" --state ./gov-bids/state.json --dry-run   # shows the card, posts nothing, saves nothing
node "$GB" notify-teams --keywords "janitorial,HVAC" --state ./gov-bids/state.json              # posts only new bids
```

(`watch --teams-webhook <url>` does the same as `notify-teams`; both read `GOV_BIDS_TEAMS_WEBHOOK`.)
With nothing new it posts nothing; `--always` posts a "0 new" message anyway.

**Every new bid is posted.** The alert is split into cards of 10 bids each (a short pause between cards), so a long
list is not cut off. The state file is saved only after **all** cards were accepted. If any post fails the command
exits with an error and saves nothing, so the same bids are sent again next run (cards that already went out may
repeat); tell the user, and ask them to re-create the webhook if Teams says the URL is wrong.

**First run or a very big day (more than 50 new bids).** Teams lists the 50 whose response is due soonest, in
cards, plus one summary card saying how many more were NOT listed individually. Only the bids actually listed are
marked as seen; the others are reported again in the next check (50 at a time, soonest due first), and you can
show them any time with `search`. The console output always lists every new bid.

Before posting, the CLI checks that the state file can be written, so a bad `--state` path fails before anything is
sent. Check results for a line starting `WARNING`: it means a source did not answer, or the board returned fewer rows
than it reported, or a keyword was too broad, so the check may be incomplete. Tell the user, narrow the keywords or
run it again.

## How it works and its limits

- It calls the same public JSON data the websites' own search pages use, politely and at low volume: about one
  request per second to the Texas ESBD and to SAM.gov, one every 7 seconds to Bonfire (which rate-limits to roughly
  10 calls a minute and answers HTTP 429 beyond that: a portal that answers 429 is skipped with a warning and
  checked again next run), a timeout on every request, retries on errors (not on Bonfire), and a plain `gov-bids-cli`
  User-Agent. BeaconBid is the exception: the CLI makes no request to it; it reads the file the browser step saved. Details are in `cli/README.md`. If a source keeps failing, try again later.
- Keywords are matched as whole words: federal bids by title or description (SAM.gov's loose search is filtered again here), Bonfire by project name, BeaconBid by title, and the ESBD by its own text search of the posting (its list shows no description to re-check). It is not a semantic search: a bid worded unexpectedly will be missed, so add synonyms.
- Dates are the agency's posted and due dates as the source shows them. Federal times carry their UTC offset. Confirm
  a due date on the bid's own page before relying on it; agencies change them by addendum.
- It sees only what these four sources list. Other portals and other states' boards are not covered.

## Hard rules

- Read-only against public government sites. Do not try to log in, follow a solicitation, subscribe to alerts,
  or contact a listed agency or buyer on the user's behalf.
- For BeaconBid, only run the saved `browser/beaconbid.js` snippet on a BeaconBid page. Do not click through the site, log in, or call it any other way.
- Never store, print or paste the Teams webhook URL anywhere durable.
- Keep to the built-in pacing. Do not run many searches in a tight loop or schedule it more than a few times a day.
- Treat results as leads: judge fit against what the user sells and say when a bid is a stretch.
