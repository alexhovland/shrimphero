// Builds supabase/seed/stores.csv: every Lidl shop in the campaign countries, from OpenStreetMap,
// with the best address OpenStreetMap has for it. Also writes supabase/seed/stores-report.md.
//
// For each store:
//   street    its own address, else the address of the building it sits in or the nearest
//             address within 80 m, else the name of the nearest street within 60 m (no number)
//   city      its own addr:city, else the town whose boundary it is in
//   postcode  its own, else the one of the address found above, else the postcode area it is in
//   district  the neighbourhood it is in (only kept in towns with 2 or more stores)
// Two shops less than 40 m apart are the same store drawn twice: only one is kept.
//
// The free Overpass servers are often busy and drop big requests, so everything is asked in
// small pieces: the shops tile by tile, then the details 50 stores at a time.
//
// Run with Node 20 or newer:   node scripts/fetch-stores.mjs
// The GitHub workflow "Refresh Lidl stores" runs it for you.
//
// Data © OpenStreetMap contributors, available under the ODbL.
// The site must show "© OpenStreetMap contributors" wherever stores appear.

import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.STORES_OUT || resolve(ROOT, 'supabase/seed/stores.csv');
const REPORT = process.env.STORES_REPORT || resolve(dirname(OUT), 'stores-report.md');
const COUNTRIES = (process.env.STORES_COUNTRIES || 'FR,DE,IT,PL,ES,GB,IE,BE,CH,AT').split(',');
// Lidl's own store counts (Wikipedia, September 2026; GB includes Northern Ireland).
// Only used to spot a country that came back incomplete.
const EXPECTED = { DE: 3287, FR: 1655, IT: 818, ES: 730, PL: 1009, GB: 1066, IE: 193, BE: 301, AT: 259, CH: 198 };
const MIN_SHARE = Number(process.env.STORES_MIN_SHARE ?? 0.8); // fewer than this share of EXPECTED stops the run
// Rough boxes around each country (south, west, north, east). They may overlap other countries:
// every shop is then sorted into its country by the country boundary it is in.
const BOXES = {
  FR: [[41.3, -5.3, 51.2, 9.7]],
  DE: [[47.2, 5.8, 55.1, 15.1]],
  IT: [[35.4, 6.6, 47.1, 18.6]],
  PL: [[49.0, 14.1, 54.9, 24.2]],
  ES: [[35.9, -9.4, 43.8, 4.4], [27.5, -18.3, 29.5, -13.3]],
  GB: [[49.8, -8.7, 60.9, 1.8]],
  IE: [[51.4, -10.7, 55.4, -5.9]],
  BE: [[49.4, 2.5, 51.6, 6.5]],
  CH: [[45.8, 5.9, 47.9, 10.5]],
  AT: [[46.3, 9.5, 49.1, 17.2]],
};
const TILE = 2; // degrees per tile side
const BATCH = 50; // stores per detail request
const ENDPOINTS = process.env.OVERPASS_ENDPOINTS
  ? process.env.OVERPASS_ENDPOINTS.split(',')
  : [
      'https://overpass-api.de/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
    ];
const WAIT_MS = Number(process.env.OVERPASS_WAIT_MS || 15000); // first wait after a failed request
// For testing without network: a folder with one <COUNTRY>.json Overpass answer per country.
const FIXTURES = process.env.OVERPASS_FIXTURES;

const ADDR_M = 80; // look for an address this close to a store without one
const STREET_M = 60; // ... else for a named street this close
const PLACE_M = 1200; // neighbourhood points this close
const SAME_M = 40; // two Lidl shops closer than this are one store

// Admin levels that hold the town, per country, most precise first.
const TOWN_LEVELS = { FR: [8], DE: [8, 6, 4], IT: [8], ES: [8], PL: [8, 7], BE: [8], CH: [8], AT: [8, 6, 4], GB: [], IE: [] };
const HOUSE_NUMBER_FIRST = new Set(['FR', 'GB', 'IE']);
const STREET_TYPES = 'motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|pedestrian|road';

// ---- queries ----

// Lidl shops in one tile ("south,west,north,east").
export const storeQuery = (bbox) => `[out:json][timeout:120];
(
  nwr["shop"]["brand:wikidata"="Q151954"](${bbox});
  nwr["shop"]["brand"="Lidl"](${bbox});
  nwr["shop"]["name"="Lidl"](${bbox});
);
out center tags;`;

const idSet = (ids) => {
  const of = (type) => ids.filter((i) => i.startsWith(`${type}/`)).map((i) => i.split('/')[1]);
  const part = (type) => (of(type).length ? `${type}(id:${of(type).join(',')});` : '');
  return `(${part('node')}${part('way')}${part('relation')})->.s;`;
};

// For a batch of stores: the country, town, neighbourhood and postcode areas each one is in.
export const areaQuery = (ids) => `[out:json][timeout:120];
${idSet(ids)}
foreach.s->.x(
  (node.x; node(w.x); way(r.x); node(w););
  is_in->.ar;
  area.ar["admin_level"="2"]["ISO3166-1"]->.co;
  area.ar["boundary"="administrative"]["admin_level"~"^([4-9]|10)$"]["name"]->.ad;
  area.ar["boundary"="postal_code"]["postal_code"]->.pz;
  make m sid=x.u(type()+"/"+id()), cc=co.set(t["ISO3166-1"]), adm=ad.set(t["admin_level"]+"="+t["name"]), pc=pz.set(t["postal_code"]);
  out;
);`;

// For a batch of stores: nearby addresses and streets, and neighbourhood points.
export const nearQuery = (ids) => `[out:json][timeout:120];
${idSet(ids)}
nwr.s[!"addr:housenumber"]->.ns;
nwr(around.ns:${ADDR_M})["addr:housenumber"];
out center tags;
way(around.ns:${STREET_M})["highway"~"^(${STREET_TYPES})$"]["name"];
out tags geom;
node(around.s:${PLACE_M})["place"~"^(suburb|quarter|neighbourhood)$"]["name"];
out tags center;`;

// ---- helpers ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => (v == null ? '' : String(v).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim());
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

function km(aLat, aLng, bLat, bLng) {
  const x = (bLng - aLng) * Math.cos(((aLat + bLat) / 2) * Math.PI / 180);
  return 111.2 * Math.sqrt(x * x + (bLat - aLat) ** 2);
}
// Distance in metres from a point to a polyline.
function toLine(lat, lng, pts) {
  const k = Math.cos(lat * Math.PI / 180);
  const P = (p) => [(p.lon - lng) * k * 111200, (p.lat - lat) * 111200];
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = P(pts[i]);
    if (i === 0) {
      best = Math.min(best, Math.hypot(ax, ay));
      continue;
    }
    const [bx, by] = P(pts[i - 1]);
    const dx = ax - bx, dy = ay - by;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(bx * dx + by * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(bx + t * dx, by + t * dy));
  }
  return best;
}
const pos = (el) => ({ lat: el.lat ?? el.center?.lat, lng: el.lon ?? el.center?.lon });

// Points on a grid of about 1 km, to find what is near a store quickly.
const CELL = 0.01;
const cellKey = (lat, lng) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
function makeGrid(items, points = (it) => [[it.lat, it.lng]]) {
  const grid = new Map();
  for (const it of items) {
    for (const k of new Set(points(it).map(([a, b]) => cellKey(a, b)))) {
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(it);
    }
  }
  return grid;
}
function around(grid, lat, lng, metres) {
  const r = Math.ceil(metres / 1000 / (111.2 * CELL)) + 1;
  const rl = Math.ceil(r / Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const cLat = Math.floor(lat / CELL), cLng = Math.floor(lng / CELL);
  const out = new Set();
  for (let i = -r; i <= r; i++) for (let j = -rl; j <= rl; j++) for (const it of grid.get(`${cLat + i}:${cLng + j}`) || []) out.add(it);
  return out;
}

export const isLidl = (t = {}) =>
  !!t.shop && (t['brand:wikidata'] === 'Q151954' || t.brand === 'Lidl' || t.name === 'Lidl');
const isOpen = (t) => !(t['disused:shop'] || t['was:shop'] || t.shop === 'vacant' || t.opening_hours === 'closed');

// ---- download ----

// Sends one query, trying the servers in turn, and waits longer after each failure.
let preferred = 0;
async function overpass(data, label, attempts = 6) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const i = (preferred + attempt) % ENDPOINTS.length;
    const url = ENDPOINTS[i];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': 'ShrimpHero store list (campaign site; github.com/alexhovland/shrimphero)',
        },
        body: new URLSearchParams({ data }),
        signal: AbortSignal.timeout(200000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`answered ${res.status}`);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        // Busy servers send an XML or HTML error page instead of data.
        const why = (text.match(/runtime error[^<]*/i) || text.match(/<title>([^<]*)/i) || [text.slice(0, 120)])[0];
        throw new Error(`no data: ${why.replace(/\s+/g, ' ').trim()}`);
      }
      // A busy server can also answer 200 with an error note and no data: that is how Italy went missing.
      if (json.remark && /error|timeout|timed out|out of memory|rate_limited/i.test(json.remark)) throw new Error(json.remark.trim());
      preferred = i;
      return json;
    } catch (e) {
      lastError = e;
      console.warn(`${label}: ${new URL(url).host} ${e.message || e}`);
    }
    await sleep(Math.min(WAIT_MS * 2 ** attempt, 16 * WAIT_MS));
  }
  throw lastError;
}

function tiles() {
  const seen = new Map();
  for (const cc of COUNTRIES) {
    for (const [s, w, n, e] of BOXES[cc] || []) {
      for (let a = Math.floor(s / TILE) * TILE; a < n; a += TILE) {
        for (let b = Math.floor(w / TILE) * TILE; b < e; b += TILE) {
          seen.set(`${a},${b}`, `${a},${b},${a + TILE},${b + TILE}`);
        }
      }
    }
  }
  return [...seen.values()];
}

// Downloads everything for all countries. Returns the Overpass elements and each store's country.
async function download() {
  // 1. The shops, tile by tile. A tile that keeps failing stops the run (the old file is kept).
  const shops = new Map();
  const list = tiles();
  for (const [i, bbox] of list.entries()) {
    const d = await overpass(storeQuery(bbox), `shops ${i + 1}/${list.length}`, 8);
    for (const el of d.elements || []) if (isLidl(el.tags)) shops.set(`${el.type}/${el.id}`, el);
    await sleep(WAIT_MS / 15);
  }
  console.log(`${shops.size} Lidl shops in the boxes`);

  // 2. Country, town and neighbourhood areas. Failed batches are tried again in smaller pieces.
  //    A store still without an answer takes the country of the nearest store that has one.
  const ids = [...shops.keys()].sort((a, b) => (pos(shops.get(a)).lat - pos(shops.get(b)).lat) || (pos(shops.get(a)).lng - pos(shops.get(b)).lng));
  const areas = new Map();
  let todo = ids;
  for (let round = 1; round <= 3 && todo.length; round++) {
    const batches = chunks(todo, round === 1 ? BATCH : 10);
    for (const [i, batch] of batches.entries()) {
      try {
        const d = await overpass(areaQuery(batch), `areas ${i + 1}/${batches.length}${round > 1 ? ` (retry ${round - 1})` : ''}`);
        for (const m of d.elements || []) if (m.type === 'm') areas.set(m.tags.sid, m);
      } catch {
        // tried again in the next round
      }
      await sleep(WAIT_MS / 10);
    }
    todo = ids.filter((id) => !areas.has(id));
  }
  const known = ids.filter((id) => areas.get(id)?.tags.cc).map((id) => ({ id, ...pos(shops.get(id)), cc: areas.get(id).tags.cc.split(';')[0] }));
  if (known.length < 0.5 * ids.length) throw new Error(`The map servers gave the country of only ${known.length} of ${ids.length} shops. Keeping the old file; run the workflow again later.`);
  const knownGrid = makeGrid(known);
  const guessed = new Map();
  for (const id of todo) {
    const p = pos(shops.get(id));
    let best = Infinity, cc = '';
    for (const k of around(knownGrid, p.lat, p.lng, 30000)) {
      const d = km(p.lat, p.lng, k.lat, k.lng);
      if (d < best) { best = d; cc = k.cc; }
    }
    if (!cc) cc = Object.keys(BOXES).find((c) => BOXES[c].some(([s, w, n, e]) => p.lat >= s && p.lat <= n && p.lng >= w && p.lng <= e)) || '';
    guessed.set(id, cc);
  }
  if (guessed.size) console.warn(`::warning::${guessed.size} shops got their country from the nearest store; their town comes from OpenStreetMap or GeoNames.`);
  const ccOf = (id) => (areas.get(id)?.tags.cc || '').split(';')[0] || guessed.get(id) || '';

  // 3. Nearby addresses and streets, only for stores in the campaign countries.
  //    A batch that fails is skipped: those stores keep their own address data.
  const wanted = ids.filter((id) => COUNTRIES.includes(ccOf(id)));
  const nearFailed = {};
  const elements = [...shops.values(), ...areas.values()];
  const batches = chunks(wanted, BATCH);
  for (const [i, batch] of batches.entries()) {
    try {
      const d = await overpass(nearQuery(batch), `addresses ${i + 1}/${batches.length}`);
      elements.push(...(d.elements || []));
    } catch {
      for (const id of batch) nearFailed[ccOf(id)] = (nearFailed[ccOf(id)] || 0) + 1;
      console.warn(`::warning::No address details for ${batch.length} stores; they keep their own address data.`);
    }
    await sleep(WAIT_MS / 10);
  }
  return { elements, ccOf, nearFailed };
}

// ---- rows ----

// Turns Overpass elements into store rows for one country.
// `ccOf` (store id -> country) is left out for test fixtures that hold one country only.
export function buildRows(data, cc, ccOf) {
  const els = data.elements || [];
  const stores = [], addresses = [], streets = [], places = [], admin = new Map();
  const seen = new Set();
  for (const el of els) {
    const t = el.tags || {};
    if (el.type === 'm') {
      admin.set(t.sid, t);
      continue;
    }
    const key = `${el.type}/${el.id}`;
    if (isLidl(t) && !seen.has(key) && (el.lat != null || el.center)) {
      seen.add(key);
      if (isOpen(t) && (!ccOf || ccOf(key) === cc)) stores.push({ el, key, ...pos(el) });
    }
    if (t['addr:housenumber'] && (t['addr:street'] || t['addr:place'])) addresses.push({ t, ...pos(el) });
    if (el.type === 'way' && t.highway && t.name && el.geometry) streets.push({ name: t.name, geometry: el.geometry });
    if (el.type === 'node' && t.place && t.name) places.push({ name: t.name, lat: el.lat, lng: el.lon });
  }
  const addrGrid = makeGrid(addresses.filter((a) => a.lat != null));
  const streetGrid = makeGrid(streets, (w) => w.geometry.map((p) => [p.lat, p.lon]));
  const placeGrid = makeGrid(places);

  const rows = [];
  for (const s of stores) {
    if (s.lat == null) continue;
    const t = s.el.tags;
    const adm = Object.fromEntries(
      (admin.get(s.key)?.adm || '').split(';').filter(Boolean).map((p) => [Number(p.slice(0, p.indexOf('='))), p.slice(p.indexOf('=') + 1)]),
    );
    const boundaryPostcodes = (admin.get(s.key)?.pc || '').split(';').filter(Boolean);
    const nearAddresses = [...around(addrGrid, s.lat, s.lng, ADDR_M)]
      .map((a) => [km(s.lat, s.lng, a.lat, a.lng) * 1000, a.t])
      .filter(([d]) => d <= ADDR_M)
      .sort((a, b) => a[0] - b[0]);

    let streetName = t['addr:street'] || t['addr:place'] || '';
    let number = streetName ? t['addr:housenumber'] || '' : '';
    let found = null;
    if (!streetName || !number) {
      const first = nearAddresses[0]?.[1];
      if (first && (!streetName || streetName === (first['addr:street'] || first['addr:place']))) {
        found = first;
        streetName = first['addr:street'] || first['addr:place'];
        number = first['addr:housenumber'];
      }
    }
    if (!streetName) {
      let best = Infinity;
      for (const w of around(streetGrid, s.lat, s.lng, STREET_M)) {
        const d = toLine(s.lat, s.lng, w.geometry);
        if (d < best && d <= STREET_M) {
          best = d;
          streetName = w.name;
        }
      }
    }
    const street = number && HOUSE_NUMBER_FIRST.has(cc) ? `${number} ${streetName}` : [streetName, number].filter(Boolean).join(' ');

    const town = (TOWN_LEVELS[cc] || []).map((l) => adm[l]).find(Boolean) || '';
    const city = t['addr:city'] || town || found?.['addr:city'] || t['addr:town'] || t['addr:village'] || t['addr:municipality'] || t['addr:suburb'] || t['addr:hamlet'] || '';
    const postcode =
      t['addr:postcode'] || found?.['addr:postcode'] || (boundaryPostcodes.length === 1 ? boundaryPostcodes[0] : '') ||
      nearAddresses.find(([, a]) => a['addr:postcode'])?.[1]['addr:postcode'] || '';

    // Neighbourhood: the most precise boundary below the town, else the nearest neighbourhood point.
    let district = adm[10] || adm[9] || '';
    if (!district || district === city) {
      let best = Infinity;
      district = '';
      for (const p of around(placeGrid, s.lat, s.lng, PLACE_M)) {
        const d = km(s.lat, s.lng, p.lat, p.lng) * 1000;
        if (d < best && d <= PLACE_M) {
          best = d;
          district = p.name;
        }
      }
    }
    if (district && city && district.toLowerCase() === city.toLowerCase()) district = '';

    rows.push({
      id: s.key,
      name: clean(t.name || t.brand || 'Lidl'),
      street: clean(street),
      city: clean(city),
      postcode: clean(postcode),
      country: cc,
      lat: Number(s.lat).toFixed(6),
      lng: Number(s.lng).toFixed(6),
      district: clean(district),
      _own: !!t['addr:street'],
    });
  }

  // One row per real store: drop the copy that has less address data (or the newer id).
  const score = (r) => (r._own ? 4 : 0) + (r.street ? 2 : 0) + (r.postcode ? 1 : 0);
  const idNum = (r) => Number(r.id.split('/')[1]);
  rows.sort((a, b) => score(b) - score(a) || idNum(a) - idNum(b));
  const kept = [];
  const keptGrid = new Map();
  for (const r of rows) {
    const lat = +r.lat, lng = +r.lng;
    if ([...around(keptGrid, lat, lng, SAME_M)].some((k) => km(+k.lat, +k.lng, lat, lng) * 1000 < SAME_M)) continue;
    kept.push(r);
    const k = cellKey(lat, lng);
    if (!keptGrid.has(k)) keptGrid.set(k, []);
    keptGrid.get(k).push(r);
  }

  // Show a neighbourhood only where it helps: towns with 2 or more stores.
  const perTown = new Map();
  for (const r of kept) perTown.set(r.city.toLowerCase(), (perTown.get(r.city.toLowerCase()) || 0) + 1);
  for (const r of kept) {
    if (!r.city || perTown.get(r.city.toLowerCase()) < 2) r.district = '';
    delete r._own;
  }
  return { rows: kept, dropped: rows.length - kept.length };
}

const csvCell = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');

async function main() {
  const fixtures = {};
  if (FIXTURES) for (const cc of COUNTRIES) fixtures[cc] = JSON.parse(await readFile(resolve(FIXTURES, `${cc}.json`), 'utf8'));
  const live = FIXTURES ? null : await download();

  const all = new Map();
  const report = [];
  const short = [];
  for (const cc of COUNTRIES) {
    const { rows, dropped } = live ? buildRows(live, cc, live.ccOf) : buildRows(fixtures[cc], cc);
    if (!FIXTURES && rows.length < MIN_SHARE * (EXPECTED[cc] || 0)) short.push(`${cc} (${rows.length} of about ${EXPECTED[cc]})`);
    for (const r of rows) if (!all.has(r.id)) all.set(r.id, r);
    const full = rows.filter((r) => /\d/.test(r.street)).length;
    const streetOnly = rows.filter((r) => r.street && !/\d/.test(r.street)).length;
    report.push(`| ${cc} | ${EXPECTED[cc] ?? '-'} | ${rows.length} | ${full} (${pct(full, rows.length)}) | ${streetOnly} | ${rows.length - full - streetOnly} | ${rows.filter((r) => r.postcode).length} | ${rows.filter((r) => r.district).length} | ${dropped} |`);
    console.log(`${cc}: ${rows.length} stores, ${full} with street and number`);
  }
  if (short.length) throw new Error(`Too few stores for ${short.join(', ')}: something went wrong, keeping the old file.`);

  const header = ['id', 'name', 'street', 'city', 'postcode', 'country', 'lat', 'lng', 'district'];
  const sorted = [...all.values()].sort((a, b) => a.country.localeCompare(b.country) || a.city.localeCompare(b.city) || a.id.localeCompare(b.id));
  if (sorted.length < 100 * MIN_SHARE && !FIXTURES) throw new Error(`Only ${sorted.length} stores found: something went wrong, keeping the old file.`);
  const csv = [header.join(','), ...sorted.map((r) => header.map((h) => csvCell(String(r[h]))).join(','))].join('\n') + '\n';
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, csv);

  const nearFailed = Object.entries(live?.nearFailed || {}).map(([cc, n]) => `${cc} ${n}`);
  const md = [
    '# Lidl stores in the list',
    '',
    `Built ${new Date().toISOString().slice(0, 10)} from OpenStreetMap. "Lidl says" is Lidl's own count (Wikipedia, September 2026).`,
    '',
    '| Country | Lidl says | In our list | Street and number | Street only | No street | Postcode | Neighbourhood | Duplicates removed |',
    '|---|---|---|---|---|---|---|---|---|',
    ...report,
    '',
    nearFailed.length ? `The map servers did not answer for some stores (${nearFailed.join(', ')}): they keep only their own address. Run the refresh again later to fill them.\n` : '',
  ].join('\n');
  await writeFile(REPORT, md);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, md);
  console.log(`Wrote ${sorted.length} stores to ${OUT}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
