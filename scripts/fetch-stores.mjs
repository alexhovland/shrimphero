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
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
// For testing without network: a folder with one <COUNTRY>.json Overpass answer per country.
const FIXTURES = process.env.OVERPASS_FIXTURES;

const ADDR_M = 80; // look for an address this close to a store without one
const STREET_M = 60; // ... else for a named street this close
const PLACE_M = 1500; // neighbourhood points this close
const SAME_M = 40; // two Lidl shops closer than this are one store

// Admin levels that hold the town, per country, most precise first.
const TOWN_LEVELS = { FR: [8], DE: [8, 6, 4], IT: [8], ES: [8], PL: [8, 7], BE: [8], CH: [8], AT: [8, 6, 4], GB: [], IE: [] };
const HOUSE_NUMBER_FIRST = new Set(['FR', 'GB', 'IE']);
const STREET_TYPES = 'motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|pedestrian|road';

// `scope` selects the search area. Countries use their boundary; tests can pass a bbox.
export const query = (scope) => `[out:json][timeout:1200][maxsize:1073741824];
${scope.area ? `area["ISO3166-1"="${scope.area}"][admin_level=2]->.c;` : ''}
(
  nwr["shop"]["brand:wikidata"="Q151954"]${scope.area ? '(area.c)' : `(${scope.bbox})`};
  nwr["shop"="supermarket"]["name"~"^Lidl( |$)",i]${scope.area ? '(area.c)' : `(${scope.bbox})`};
)->.s;
.s out center tags;
nwr.s[!"addr:housenumber"]->.ns;
nwr(around.ns:${ADDR_M})["addr:housenumber"];
out center tags;
way(around.ns:${STREET_M})["highway"~"^(${STREET_TYPES})$"]["name"];
out tags geom;
node(around.s:${PLACE_M})["place"~"^(suburb|quarter|neighbourhood)$"]["name"];
out tags center;
foreach.s->.x(
  (node.x; node(w.x); way(r.x); node(w););
  is_in->.ar;
  area.ar["boundary"="administrative"]["admin_level"~"^([4-9]|10)$"]["name"]->.ad;
  area.ar["boundary"="postal_code"]["postal_code"]->.pz;
  make m sid=x.u(type()+"/"+id()), adm=ad.set(t["admin_level"]+"="+t["name"]), pc=pz.set(t["postal_code"]);
  out;
);`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => (v == null ? '' : String(v).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim());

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
    if (i === 0) best = Math.min(best, Math.hypot(ax, ay));
    if (i === 0) continue;
    const [bx, by] = P(pts[i - 1]);
    const dx = ax - bx, dy = ay - by;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(bx * dx + by * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(bx + t * dx, by + t * dy));
  }
  return best;
}
const pos = (el) => ({ lat: el.lat ?? el.center?.lat, lng: el.lon ?? el.center?.lon });

export const isLidl = (t = {}) =>
  !!t.shop && (t['brand:wikidata'] === 'Q151954' || (t.shop === 'supermarket' && /^lidl( |$)/i.test(t.name || '')));
const isOpen = (t) => !(t['disused:shop'] || t['was:shop'] || t.shop === 'vacant' || t.opening_hours === 'closed');

async function overpass(cc) {
  if (FIXTURES) return JSON.parse(await readFile(resolve(FIXTURES, `${cc}.json`), 'utf8'));
  let lastError;
  for (let attempt = 0; attempt < 9; attempt++) {
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'ShrimpHero store list (campaign site)' },
        body: new URLSearchParams({ data: query({ area: cc }) }),
      });
      if (!res.ok) throw new Error(`${url} answered ${res.status}`);
      const data = await res.json();
      // A busy server can answer 200 with an error note and no data: that is how Italy went missing.
      if (data.remark && /error|timeout|timed out|out of memory/i.test(data.remark)) throw new Error(`${url}: ${data.remark}`);
      const n = (data.elements || []).filter((e) => isLidl(e.tags)).length;
      if (n < 0.8 * (EXPECTED[cc] || 0)) throw new Error(`${url}: only ${n} stores for ${cc}, expected about ${EXPECTED[cc]}`);
      return data;
    } catch (e) {
      lastError = e;
      console.warn(`${cc}: ${e.message || e}`);
    }
    await sleep(20000 * (attempt + 1));
  }
  throw lastError;
}

// Turns one Overpass answer into store rows.
export function buildRows(data, cc) {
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
      if (isOpen(t)) stores.push({ el, key, ...pos(el) });
    }
    if (t['addr:housenumber'] && (t['addr:street'] || t['addr:place'])) addresses.push({ t, ...pos(el) });
    if (el.type === 'way' && t.highway && t.name && el.geometry) streets.push({ name: t.name, geometry: el.geometry });
    if (el.type === 'node' && t.place && t.name) places.push({ name: t.name, place: t.place, lat: el.lat, lng: el.lon });
  }

  const rows = [];
  for (const s of stores) {
    if (s.lat == null) continue;
    const t = s.el.tags;
    const adm = Object.fromEntries(
      (admin.get(s.key)?.adm || '').split(';').filter(Boolean).map((p) => [Number(p.slice(0, p.indexOf('='))), p.slice(p.indexOf('=') + 1)]),
    );
    const boundaryPostcodes = (admin.get(s.key)?.pc || '').split(';').filter(Boolean);

    let streetName = t['addr:street'] || t['addr:place'] || '';
    let number = t['addr:street'] || t['addr:place'] ? t['addr:housenumber'] || '' : '';
    let found = null;
    if (!streetName || !number) {
      let best = Infinity;
      for (const a of addresses) {
        const d = km(s.lat, s.lng, a.lat, a.lng) * 1000;
        if (d < best && d <= ADDR_M) { best = d; found = a.t; }
      }
      if (found && (!streetName || streetName === (found['addr:street'] || found['addr:place']))) {
        streetName = found['addr:street'] || found['addr:place'];
        number = found['addr:housenumber'];
      } else found = null;
    }
    if (!streetName) {
      let best = Infinity;
      for (const w of streets) {
        const d = toLine(s.lat, s.lng, w.geometry);
        if (d < best && d <= STREET_M) { best = d; streetName = w.name; }
      }
    }
    const street = number && HOUSE_NUMBER_FIRST.has(cc) ? `${number} ${streetName}` : [streetName, number].filter(Boolean).join(' ');

    const town = (TOWN_LEVELS[cc] || []).map((l) => adm[l]).find(Boolean) || '';
    const city = t['addr:city'] || town || found?.['addr:city'] || t['addr:town'] || t['addr:village'] || t['addr:municipality'] || t['addr:suburb'] || t['addr:hamlet'] || '';
    let postcode = t['addr:postcode'] || found?.['addr:postcode'] || (boundaryPostcodes.length === 1 ? boundaryPostcodes[0] : '');
    if (!postcode) {
      let best = Infinity;
      for (const a of addresses) {
        const d = km(s.lat, s.lng, a.lat, a.lng) * 1000;
        if (a.t['addr:postcode'] && d < best && d <= ADDR_M) { best = d; postcode = a.t['addr:postcode']; }
      }
    }

    // Neighbourhood: the most precise boundary below the town, else the nearest neighbourhood point.
    let district = adm[10] || adm[9] || '';
    if (!district || district === city) {
      let best = Infinity;
      district = '';
      for (const p of places) {
        const d = km(s.lat, s.lng, p.lat, p.lng) * 1000;
        if (d < best && d <= PLACE_M) { best = d; district = p.name; }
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
  for (const r of rows) {
    if (kept.some((k) => km(+k.lat, +k.lng, +r.lat, +r.lng) * 1000 < SAME_M)) continue;
    kept.push(r);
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
  const all = new Map();
  const report = [];
  for (const cc of COUNTRIES) {
    const data = await overpass(cc);
    const { rows, dropped } = buildRows(data, cc);
    for (const r of rows) if (!all.has(r.id)) all.set(r.id, r);
    const full = rows.filter((r) => /\d/.test(r.street)).length;
    const streetOnly = rows.filter((r) => r.street && !/\d/.test(r.street)).length;
    report.push(`| ${cc} | ${EXPECTED[cc] ?? '-'} | ${rows.length} | ${full} (${pct(full, rows.length)}) | ${streetOnly} | ${rows.length - full - streetOnly} | ${rows.filter((r) => r.postcode).length} | ${rows.filter((r) => r.district).length} | ${dropped} |`);
    console.log(`${cc}: ${rows.length} stores, ${full} with street and number`);
    if (!FIXTURES) await sleep(10000); // be gentle with the free Overpass servers
  }
  const header = ['id', 'name', 'street', 'city', 'postcode', 'country', 'lat', 'lng', 'district'];
  const sorted = [...all.values()].sort((a, b) => a.country.localeCompare(b.country) || a.city.localeCompare(b.city) || a.id.localeCompare(b.id));
  if (sorted.length < 100 && !FIXTURES) throw new Error(`Only ${sorted.length} stores found: something went wrong, keeping the old file.`);
  const csv = [header.join(','), ...sorted.map((r) => header.map((h) => csvCell(String(r[h]))).join(','))].join('\n') + '\n';
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, csv);
  const md = [
    '# Lidl stores in the list',
    '',
    `Built ${new Date().toISOString().slice(0, 10)} from OpenStreetMap. "Lidl says" is Lidl's own count (Wikipedia, September 2026).`,
    '',
    '| Country | Lidl says | In our list | Street and number | Street only | No street | Postcode | Neighbourhood | Duplicates removed |',
    '|---|---|---|---|---|---|---|---|---|',
    ...report,
    '',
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
