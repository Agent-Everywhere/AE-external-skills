// Plain-text and JSON rendering for search and watch results.

const line = (s) => s + "\n";
const ADJACENT_HEADING = "Adjacent (partner/sub or confirm capability)";

export function renderRow(r, i) {
  const due = r.due ? `due ${r.due}${r.due_time ? ` ${r.due_time}` : ""}` : "due date not listed";
  const contact = [r.contact && r.contact.name, r.contact && r.contact.email, r.contact && r.contact.phone].filter(Boolean).join(" | ");
  const place = r.place ? (r.location_note ? `${r.place} (${r.location_note})` : r.place) : r.location_note;
  return [
    `${i + 1}. [${r.source}]${r.tier === "adjacent" ? " [adjacent]" : ""} ${r.title}`,
    `   ${r.agency || "agency not listed"} | ${r.id || "no solicitation #"} | posted ${r.posted || "n/a"} | ${due}${r.status ? ` | ${r.status}` : ""}`,
    ...(place ? [`   place: ${place}`] : []),
    ...(contact ? [`   contact: ${contact}`] : []),
    `   ${r.url}`,
    ...(r.matched && r.matched.length ? [`   matched: ${r.matched.map((k) => `${k} (${(r.matched_in && r.matched_in[k]) || "?"})`).join("; ")}`] : []),
  ].join("\n") + "\n";
}

/** Rows as a numbered list; with `grouped` (a profile was used) Core comes first, then Adjacent, each with a heading. */
export function renderRows(rows, grouped = false) {
  if (!grouped) return rows.map((r, i) => renderRow(r, i)).join("\n");
  const core = rows.filter((r) => r.tier !== "adjacent");
  const adj = rows.filter((r) => r.tier === "adjacent");
  let out = "";
  let n = 0;
  if (core.length) out += `== Core (${core.length}) ==\n\n` + core.map((r) => renderRow(r, n++)).join("\n");
  if (adj.length) out += `${out ? "\n" : ""}== ${ADJACENT_HEADING} (${adj.length}) ==\n\n` + adj.map((r) => renderRow(r, n++)).join("\n");
  return out;
}

export function renderSources(sources) {
  const parts = Object.entries(sources).map(([name, s]) => (s.ok ? `${name} ${s.count}` : `${name} FAILED`));
  return line(`Sources: ${parts.join(", ")}.`);
}

export function renderClosing(rows) {
  if (!rows.length) return line("Closing in the next 7 days: none.");
  let out = line(`Closing in the next 7 days (${rows.length}):`);
  for (const r of rows) out += line(`  due ${r.due}${r.due_time ? ` ${r.due_time}` : ""} | [${r.source}] ${r.agency || "agency not listed"} | ${r.title} | ${r.url}`);
  return out;
}

export function renderSearch({ rows, total, sources, warnings, notes, grouped = false }) {
  let out = line(`${total} open bid${total === 1 ? "" : "s"} match${total === 1 ? "es" : ""} your keywords${rows.length < total ? ` (showing ${rows.length})` : ""}.`);
  out += renderSources(sources);
  if (rows.length) out += "\n" + renderRows(rows, grouped);
  for (const m of warnings || []) out += line(`\n${m}`);
  for (const m of notes || []) out += line(`NOTE: ${m}`);
  return out;
}

const unitLabel = (u) => (u.startsWith("bonfire:") ? `Bonfire portal ${u.slice(8)}` : u);

export function renderWatch(w) {
  const { baseline, firstFor = [], firstRows = [], fresh, totalMatching, statePath, teams, stateSaved = true, warnings = [], deferred = 0, sources = {}, closing = [], grouped = false } = w;
  let out = "";
  if (baseline) {
    out += line(`First check: no earlier results are saved, so all ${fresh.length} open bid${fresh.length === 1 ? "" : "s"} matching your keywords are reported as new. From the next run only new ones are listed.`);
  } else if (!fresh.length) {
    out += line(`0 new bids since the last check (${totalMatching} open and matching in total).`);
  } else {
    out += line(`${fresh.length} new bid${fresh.length === 1 ? "" : "s"} since the last check (${totalMatching} open and matching in total).`);
  }
  if (firstFor.length) out += line(`First check for ${firstFor.map(unitLabel).join(", ")}: this is the first time ${firstFor.length === 1 ? "it" : "they"} answered, so the ${firstRows.length} bid${firstRows.length === 1 ? "" : "s"} already open ${firstRows.length === 1 ? "is" : "are"} listed once below as the starting picture and not sent to Teams as new.`);
  out += renderSources(sources);
  for (const m of warnings) out += line(m);
  if (fresh.length) out += "\n" + renderRows(fresh, grouped);
  if (firstRows.length) out += `\n== First check: already open at ${firstFor.map(unitLabel).join(", ")} (${firstRows.length}) ==\n\n` + renderRows(firstRows, grouped);
  out += "\n" + renderClosing(closing);
  if (teams) out += line(`\nTeams: ${teams}`);
  if (deferred) out += line(`${deferred} of these were not listed individually in Teams and are not marked as seen, so they will be reported again in the next check.`);
  out += line(stateSaved ? `\nState saved to ${statePath}.` : "\nState NOT saved, so these bids will be reported again next run.");
  return out;
}
