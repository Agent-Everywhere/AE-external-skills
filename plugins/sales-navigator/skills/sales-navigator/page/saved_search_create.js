// saved_search_create.js: create ONE saved people (lead) search. A seat WRITE: only after the user confirmed the exact
// saved-search name this run. Never modifies, renames or deletes a saved search (there is no delete here).
// Standalone (browser JS tool): run it as the async IIFE  (<this function>)({...params})  or build that with
//   python3 runtime/session.py --emit saved_search_create.js --params '{...}' --compact   (add --form return if the tool needs `return`).
// Run on a loaded, signed-in linkedin.com/sales page, after csrf_ready.js reports ready.
// @params name query leadSearchQuery seat reuse dryRun delayMs
// @required name query|leadSearchQuery
// params: { name: the confirmed saved-search name,
//   query: a Rest.li search query as lead_search.js takes it, e.g. "(filters:List((type:PAST_COMPANY,values:List((id:urn%3Ali%3Aorganization%3A1,selectionType:INCLUDED)))))"
//     (a query copied from a page URL is cleaned: recentSearchParam stripped, unquoted once); converted here to the JSON form,
//     ids and text percent-decoded once, (or)
//   leadSearchQuery: that search as plain JSON, { filters: [{ type, values: [{ id|text, selectionType }] }], keywords? },
//     with raw ids (urn:li:organization:<id>) and plain text,
//   seat?: a seat urn "urn:li:seat:<digits>" (default: the seat of an existing saved search, else the only licence from
//     the identity call; with several licences and no existing saved search to go by it returns seat_ambiguous and the
//     seats, before any write, so the user can choose and the caller passes `seat`),
//   reuse?: true to return the existing saved search with that name instead of refusing,
//   dryRun?: true to stop before the POST and return { dryRun: true, seat, seatSource, licenses, body } (reads only, no write),
//   delayMs?: 1500 between reads }
// Verified 2026-11-20: POST /sales-api/salesApiSavedSearchesV2 (content-type application/json; charset=UTF-8) with
//   { name, seat, useCase: 'SAVED_LEAD_SEARCH', frequency: 'DAILY', filters: [], keywords: '', searchQuery: { leadSearchQuery } }
//   returns 201 with an empty body and the id in the x-restli-id header ({seat=urn:li:seat:N, id=N}). The seat comes from
//   GET /sales-api/salesApiIdentity?q=findLicensesByCurrentMember&includeRecentlyInactiveDueToAdminReassignment=true
//   (elements carry seatUrn). `frequency` is the model default; other values are untested.
// Seen 2026-11-30 (AE-TKT-0085): that identity call can come back with no seatUrn at all. The seat is then the one every
//   existing saved search carries (seatSource existing_saved_search); a seat urn anywhere inside an identity element counts
//   too, not only a top-level seatUrn. Only with no licence and no saved search to go by is it seat_not_found.
// Reads the saved searches first (same listing as saved_searches.js, paged while a page returns a full 50 rows, at most
// 40 pages; hitting the cap is the error too_many_saved_searches and nothing is written): a search with the same name
// (trimmed, case-insensitive) is refused with error saved_search_name_exists (and its id) unless `reuse` is true.
// After the POST it re-lists and checks the listing's echo of the filters. Measured 2026-11-20: each listed filter is
// { type, singleFilterMetadata: { searchFilterConfig: { title }, values: [{ displayValue, selectionType, id }] } } and the
// listing seen 2026-11-30 (AE-TKT-0085) carries the type only as singleFilterMetadata.type, so the type is read from either
// place (an echoed entry with no type at all counts for nothing); and the
// echo can hold MORE entries than were sent, so lengths are not compared. Rule: every sent filter type appears among the
// echoed types AND its echoed value count equals the sent value count. verified is true only then; otherwise
// { verified: false, error: 'filters_not_echoed', sent, echoed } (type: count summaries): the caller stops and tells the user
// to remove that saved search by hand (nothing here deletes). The same check runs on the `reuse` path.
// Unsupported top-level keys in `query` (anything but filters and keywords) are the error unsupported_query_keys.
// Log it as small calls and one saved search.
// returns: { status, id, name, seat, seatSource, licenses, verified, sent, echoed, filterCount, echo, reused }
//   or { status, error|body } (errors: seat_ambiguous with seats, filters_not_echoed, created_not_listed, too_many_saved_searches, ...)
async (params) => {
  const p = params || {};
  const name = String(p.name === undefined || p.name === null ? '' : p.name).trim();
  if (!name) return { status: 0, error: 'name_required' };
  const csrfMatch = (() => { try { return document.cookie; } catch (e) { return ''; } })().match(/JSESSIONID="?([^";]+)/);
  if (!csrfMatch) return { status: 0, error: 'csrf_missing' };
  const cleanQuery = (input) => {
    let s = String(input || '').trim();
    if (/^https?:/i.test(s)) {
      const i = s.indexOf('query=');
      s = i >= 0 ? s.slice(i + 6).split('&')[0] : '';
    }
    if (/^%28/i.test(s)) s = decodeURIComponent(s);
    const at = s.indexOf('recentSearchParam:');
    if (at >= 0) {
      const open = s.indexOf('(', at);
      let depth = 0, end = -1;
      for (let i = open; i >= 0 && i < s.length; i++) {
        if (s[i] === '(') depth++;
        else if (s[i] === ')' && --depth === 0) { end = i; break; }
      }
      if (end > 0) {
        let from = at, to = end + 1;
        if (s[to] === ',') to++;
        else if (s[from - 1] === ',') from--;
        s = s.slice(0, from) + s.slice(to);
      }
    }
    return s;
  };
  // Rest.li object notation to JSON: (k:v,k2:v2) is an object, List(a,b) an array, anything else a string, percent-decoded once.
  const parseRestli = (s) => {
    let i = 0;
    const fail = (why) => { throw new Error('query_parse: ' + why + ' at ' + i); };
    const scalar = () => {
      const from = i;
      while (i < s.length && s[i] !== ',' && s[i] !== ')') i++;
      return decodeURIComponent(s.slice(from, i));
    };
    const value = () => {
      if (s.startsWith('List(', i)) {
        i += 5;
        const arr = [];
        if (s[i] === ')') { i++; return arr; }
        for (;;) {
          arr.push(value());
          if (s[i] === ',') { i++; continue; }
          if (s[i] === ')') { i++; return arr; }
          fail('expected , or ) in a List');
        }
      }
      if (s[i] === '(') {
        i++;
        const obj = {};
        if (s[i] === ')') { i++; return obj; }
        for (;;) {
          const colon = s.indexOf(':', i);
          if (colon < 0) fail('expected key:value');
          const key = s.slice(i, colon);
          i = colon + 1;
          obj[key] = value();
          if (s[i] === ',') { i++; continue; }
          if (s[i] === ')') { i++; return obj; }
          fail('expected , or ) in an object');
        }
      }
      return scalar();
    };
    const out = value();
    if (i !== s.length) fail('trailing text');
    return out;
  };
  let lead = null;
  try {
    if (p.leadSearchQuery && typeof p.leadSearchQuery === 'object') {
      lead = p.leadSearchQuery;
    } else if (p.query) {
      const parsed = parseRestli(cleanQuery(p.query));
      const extra = Object.keys(parsed).filter((k) => k !== 'filters' && k !== 'keywords');
      if (extra.length) return { status: 0, error: 'unsupported_query_keys', keys: extra };
      lead = { filters: parsed.filters };
      if (parsed.keywords) lead.keywords = parsed.keywords;
    }
  } catch (e) {
    return { status: 0, error: 'query_invalid', detail: String(e).slice(0, 200) };
  }
  if (!lead || !Array.isArray(lead.filters) || !lead.filters.length || !lead.filters.every((f) => f && typeof f.type === 'string'
      && Array.isArray(f.values) && f.values.length)) return { status: 0, error: 'query_invalid' };
  if (p.seat !== undefined && !/^urn:li:seat:\d+$/.test(String(p.seat))) return { status: 0, error: 'seat_invalid' };
  const delay = Number.isFinite(p.delayMs) ? p.delayMs : 1500;
  const headers = { 'csrf-token': csrfMatch[1], 'x-restli-protocol-version': '2.0.0', 'accept': 'application/json' };
  const DECORATION = '%28createdAt%2Cid%2ClastViewedAt%2Cname%2CnewHitsCount%2Cseat%2Ckeywords%2Cfilters%29';
  const listAll = async () => {
    const all = [];
    let start = 0;
    for (let page = 0; page < 40; page++) {
      if (page > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const r = await fetch('/sales-api/salesApiSavedSearchesV2?q=savedPeopleSearches&count=50&start=' + start +
        '&decoration=' + DECORATION, { credentials: 'include', headers });
      if (r.status !== 200) return { status: r.status, body: (await r.text()).slice(0, 200) };
      const j = await r.json();
      const els = j.elements || [];
      all.push(...els);
      start += els.length;
      if (els.length < 50) return { status: 200, all };
    }
    return { status: 0, error: 'too_many_saved_searches' };
  };
  const summary = (filters) => {
    const out = {};
    for (const f of filters || []) {
      const meta = (f && f.singleFilterMetadata) || {};
      const type = (f && f.type) || meta.type || (meta.searchFilterConfig && meta.searchFilterConfig.type);
      if (typeof type !== 'string' || !type) continue;
      const values = meta.values || (f && f.values) || [];
      out[type] = (out[type] || 0) + values.length;
    }
    return out;
  };
  const sentSummary = summary(lead.filters);
  const compare = (hit) => {
    const echoed = summary(hit.filters);
    const ok = Object.keys(sentSummary).every((t) => echoed[t] === sentSummary[t]);
    return { ok, echoed };
  };
  const findByName = (all) => all.find((e) => String(e.name || '').trim().toLowerCase() === name.toLowerCase());
  try {
    const before = await listAll();
    if (before.status !== 200) return before;
    const same = findByName(before.all);
    if (same) {
      if (p.reuse !== true) return { status: 0, error: 'saved_search_name_exists', id: same.id, name: same.name };
      const cmp = compare(same);
      const base = { status: 200, id: same.id, name: same.name, seat: same.seat, reused: true, sent: sentSummary,
        echoed: cmp.echoed, filterCount: Array.isArray(same.filters) ? same.filters.length : 0 };
      return cmp.ok ? Object.assign(base, { verified: true })
        : Object.assign(base, { verified: false, error: 'filters_not_echoed' });
    }
    let seat = p.seat === undefined ? '' : String(p.seat);
    let seatSource = seat ? 'param' : '';
    let licenses;
    if (!seat) {
      const r = await fetch('/sales-api/salesApiIdentity?q=findLicensesByCurrentMember&includeRecentlyInactiveDueToAdminReassignment=true',
        { credentials: 'include', headers });
      if (r.status !== 200) return { status: r.status, error: 'seat_lookup_failed', body: (await r.text()).slice(0, 200) };
      const j = await r.json();
      // A seat urn anywhere in an element (seatUrn, or nested), one per element: the shape has moved before.
      const SEAT_RE = /^urn:li:seat:\d+$/;
      const findSeat = (v, depth) => {
        if (typeof v === 'string') return SEAT_RE.test(v) ? v : null;
        if (!v || typeof v !== 'object' || depth > 4) return null;
        if (typeof v.seatUrn === 'string' && SEAT_RE.test(v.seatUrn)) return v.seatUrn;
        for (const k of Object.keys(v)) { const hit = findSeat(v[k], depth + 1); if (hit) return hit; }
        return null;
      };
      const urns = [...new Set((j.elements || []).map((e) => findSeat(e, 0)).filter(Boolean))];
      licenses = urns.length;
      const savedSeats = [...new Set(before.all.map((e) => e && e.seat).filter((u) => typeof u === 'string' && SEAT_RE.test(u)))];
      const known = savedSeats.find((u) => urns.includes(u));
      if (known) { seat = known; seatSource = 'existing_saved_search'; }
      else if (urns.length === 1) { seat = urns[0]; seatSource = 'only_license'; }
      else if (urns.length > 1) return { status: 0, error: 'seat_ambiguous', seats: urns, licenses: urns.length };
      else if (savedSeats.length === 1) { seat = savedSeats[0]; seatSource = 'existing_saved_search'; }
      else if (savedSeats.length > 1) return { status: 0, error: 'seat_ambiguous', seats: savedSeats, licenses: 0 };
      else return { status: 0, error: 'seat_not_found', licenses: 0 };
    }
    const body = { name, seat, useCase: 'SAVED_LEAD_SEARCH', frequency: 'DAILY', filters: [], keywords: '',
      searchQuery: { leadSearchQuery: lead } };
    if (p.dryRun === true) return { status: 0, dryRun: true, name, seat, seatSource, licenses, sent: sentSummary, body };
    const r = await fetch('/sales-api/salesApiSavedSearchesV2', {
      method: 'POST',
      credentials: 'include',
      headers: Object.assign({ 'content-type': 'application/json; charset=UTF-8' }, headers),
      body: JSON.stringify(body),
    });
    if (r.status < 200 || r.status > 299) return { status: r.status, body: (await r.text()).slice(0, 200) };
    const header = r.headers && r.headers.get ? r.headers.get('x-restli-id') : null;
    const m = header ? String(header).match(/id=(\d+)/) : null;
    let id = m ? m[1] : null;
    await new Promise((resolve) => setTimeout(resolve, delay));
    const after = await listAll();
    if (after.status !== 200) return { status: after.status, error: 'created_but_unverified', id, body: after.body };
    const hit = findByName(after.all);
    if (id === null && hit) id = String(hit.id);
    const cmp = hit ? compare(hit) : { ok: false, echoed: {} };
    const echo = hit ? JSON.stringify(hit.filters || []) : '';
    const res = { status: r.status, id, name, seat, seatSource, licenses, verified: cmp.ok, sent: sentSummary, echoed: cmp.echoed,
      filterCount: hit && Array.isArray(hit.filters) ? hit.filters.length : 0, echo: echo.slice(0, 2000), reused: false };
    if (!hit) res.error = 'created_not_listed';
    else if (!cmp.ok) res.error = 'filters_not_echoed';
    return res;
  } catch (e) {
    return { status: 0, error: String(e).slice(0, 200) };
  }
}
