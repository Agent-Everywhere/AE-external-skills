(async () => {
  // Run this on a page of www.beaconbid.com in a real browser (the site blocks scripts and curl).
  // It asks BeaconBid's own list query for every open solicitation and returns compact JSON text.
  const STATE = 'TX';           // keep only agencies in this state
  const PAGE_SIZE = 200;
  const MAX_PAGES = 20;
  const query = 'query L($status:String,$start:Int,$pageSize:Int){solicitations(status:$status,start:$start,pageSize:$pageSize){total data{id refnum title dueDate type agency{name tag location{region{abbr}}}}}}';

  const all = [];
  let total = 0;
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetch('/api/gql?operation=L', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationName: 'L', query, variables: { status: 'open', start: all.length, pageSize: PAGE_SIZE } }),
    });
    if (!res.ok) throw new Error('BeaconBid answered HTTP ' + res.status + '. Open a BeaconBid page and wait for it to load, then run this again.');
    const list = ((await res.json()).data || {}).solicitations;
    if (!list || !Array.isArray(list.data)) throw new Error('BeaconBid sent no solicitation list. Run this on a www.beaconbid.com page.');
    total = list.total;
    all.push(...list.data);
    if (all.length >= total || !list.data.length) break;
    if (page === MAX_PAGES - 1) truncated = true;
  }

  const seen = new Set();
  const rows = all
    .filter((s) => s.agency && s.agency.location && s.agency.location.region && s.agency.location.region.abbr === STATE)
    .filter((s) => !seen.has(s.id) && seen.add(s.id)) // paging can repeat a bid
    .map((s) => ({
      id: s.id,
      refnum: s.refnum,
      title: s.title,
      agency: s.agency.name,
      agency_tag: s.agency.tag,
      due_utc: s.dueDate ? s.dueDate.utcDate : null,
      due_zone: s.dueDate ? s.dueDate.specifiedZone : null,
      type: s.type,
      url: 'https://www.beaconbid.com/solicitations/' + encodeURIComponent(s.agency.tag) + '/' + encodeURIComponent(s.id),
    }));
  return JSON.stringify({ source: 'beaconbid', state: STATE, fetched_at: new Date().toISOString(), total_open: total, ...(truncated ? { truncated } : {}), rows });
})()
