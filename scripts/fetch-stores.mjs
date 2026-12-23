// Builds supabase/seed/stores.csv: every Lidl store in the campaign countries, with street,
// number and postcode. Also writes supabase/seed/stores-report.md and supabase/seed/store-ids.csv.
//
// Source: the weekly Lidl list of All The Places (https://www.alltheplaces.xyz/).
// It tries the newest run first, then up to 3 older runs if a country comes back incomplete.
//
// Store ids never change. store-ids.csv remembers which id each Lidl store number got. A store
// seen for the first time takes the id of the old store on the map within 250 m (so stickers
// already logged stay on it), else a new id "lidl/<store number>".
//
// Run with Node 20 or newer:   node scripts/fetch-stores.mjs
// For a test without network:  ATP_FILE=/path/to/lidl.geojson node scripts/fetch-stores.mjs
// The GitHub workflow "Refresh Lidl stores" runs it for you.

import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.STORES_OUT || resolve(ROOT, 'supabase/seed/stores.csv');
const REPORT = process.env.STORES_REPORT || resolve(dirname(OUT), 'stores-report.md');
const IDS = process.env.STORES_IDS || resolve(dirname(OUT), 'store-ids.csv');
const COUNTRIES = ['FR', 'DE', 'IT', 'PL', 'ES', 'GB', 'IE', 'BE', 'CH', 'AT', 'SK', 'CZ'];
// Lidl's own store counts (Wikipedia, September 2026; GB includes Northern Ireland).
// Only used to spot a country that came back incomplete.
const EXPECTED = { DE: 3287, FR: 1655, IT: 818, ES: 730, PL: 1009, GB: 1066, IE: 193, BE: 301, AT: 259, CH: 198, SK: 184, CZ: 329 };
const MIN_SHARE = Number(process.env.STORES_MIN_SHARE ?? 0.8); // fewer than this share of EXPECTED: try an older run
const RUNS = 'https://alltheplaces-data.openaddresses.io/runs';
const SPIDER = 'lidl';
const ATP_FILE = process.env.ATP_FILE;
const MATCH_M = 250; // a new store takes the id of an old store this close
// Lidl's branch names hold a neighbourhood in these countries ("Schwabing", "Clapham", "Bcn-Barceloneta").
const DISTRICT_CC = new Set(['DE', 'AT', 'CH', 'GB', 'IE', 'ES']);
const NUMBER_FIRST = new Set(['FR', 'GB', 'IE']); // "14 Avenue d'Altkirch"
const NUMBER_COMMA = new Set(['ES', 'IT']); // "Carrer de Pujades, 15-17"

// ---- CSV ----
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.length > 1 || r[0]);
}
async function readCsv(file) {
  if (!existsSync(file)) return [];
  const [header, ...data] = parseCsv(await readFile(file, 'utf8'));
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}
const csvCell = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

// ---- text clean-up ----
const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// Words of a name, for comparing: no accents, "Luisenstraße" and "Luisenstr." both "luisenstr".
const words = (s) => fold(s)
  .replace(/(stra(ss|ß)e|str)\b\.?/g, 'str')
  .split(/[^a-z0-9]+/)
  .filter((w) => w.length >= 4);
const isUpper = (s) => /\p{Lu}{3}/u.test(s) && s === s.toUpperCase();
const SMALL = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'sur', 'sous', 'en', 'et', 'aux', 'au', 'lès', 'lez', 'of', 'the', 'and']);
function titleCase(s) {
  return s.toLowerCase().replace(/[\p{L}']+/gu, (w, at) => {
    if (at > 0 && SMALL.has(w)) return w;
    if (/^[dl]'/.test(w)) return (at > 0 ? w.charAt(0) : w.charAt(0).toUpperCase()) + "'" + w.charAt(2).toUpperCase() + w.slice(3);
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).replace(/\bSt\b(?= \p{L})/gu, 'Saint').replace(/\bSte\b(?= \p{L})/gu, 'Sainte');
}

// A house number: "6", "1a", "25 c", "600-604", "53/55", "65/b", "32A/U1", "1313bis", "s/n", "snc".
const isHouseNumber = (s) => /^(?:s\/n|snc|\d[\dA-Za-z\s/.+&–-]{0,13})$/i.test(s) && !/[a-z]{4,}/i.test(s);

// All The Places writes "6, Eggenberger Allee". Put the number where people of that country expect it.
export function formatStreet(raw, cc) {
  let s = (raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const m = s.match(/^([^,]+),\s*(.+)$/);
  if (m && isHouseNumber(m[1].trim())) {
    const number = m[1].trim().replace(/^S\/N$/i, 's/n').replace(/\s*([-–/+])\s*/g, '$1');
    const [first, ...rest] = m[2].trim().split(/,\s*/);
    let street;
    if (NUMBER_FIRST.has(cc)) street = `${number} ${first}`;
    else if (NUMBER_COMMA.has(cc)) street = `${first}, ${number}`;
    else street = `${first} ${number}`;
    s = [street, ...rest].join(', ');
  }
  s = s.replace(/,\s*\(/g, ' (');
  if (cc === 'ES') s = s.replace(/\bC\/(?=\S)/g, 'C/ ').replace(/\b(Avda|Rbla)\.(?=\S)/g, '$1. ');
  if (cc === 'IE') s = s.replace(/,?\s+Dub(l)?in \d+\s?w?$/i, ''); // "Thomas Street Dublin 8": the postcode says it
  if (isUpper(s)) s = titleCase(s);
  return s;
}

export function formatCity(raw, cc) {
  let s = (raw || '').replace(/\s+/g, ' ').trim();
  // Lidl France adds its own store nickname, "Aureilhan (Lacs)", and Spain the island, "Ingenio (Gran Canaria)".
  // Elsewhere the brackets are part of the name: "Halle (Saale)", "Muri (AG)", "Milano (MI)".
  if (cc === 'FR' || cc === 'ES') s = s.replace(/\s*\([^)]*\)$/, '');
  if (isUpper(s)) s = titleCase(s);
  return s;
}

// Lidl's branch name, when it names a neighbourhood that the street and town don't already show.
const STREETISH = /(str|stra(ss|ß)e|weg|allee|platz|damm|gasse|ufer)\b|\b(road|street|lane|avenue|way|drive|centre|calle|carrer|avda|avinguda|passeig|paseo|plaza|pla[cç]a|p[cç]a|ronda|rambla|rbla|ctra|carretera|camino|travessera)\b|\bc\/|\d|_|\|/i;
const compact = (s) => fold(s).replace(/stra(ss|ß)e|str\b\.?/g, 'str').replace(/[^a-z]/g, '');
export function districtOf(branch, cc, city, street) {
  if (!DISTRICT_CC.has(cc) || !branch) return '';
  let b = branch.replace(/\(Fil\.?\s*Nr\.?[^)]*\)/gi, '').replace(/\s+/g, ' ').trim();
  const bezirk = b.match(/\b(\d{1,2}\. Bezirk)$/); // Vienna: "Wien, 20. Bezirk"
  if (bezirk) return bezirk[1];
  if (cc === 'ES') b = b.replace(/^.*-\s*/, ''); // "Bcn-Barceloneta", "Esplugues-Tres Molinos"
  if (fold(b).startsWith(fold(city))) b = b.slice(city.length).replace(/^[\s,-]+/, ''); // "Stratford-upon-Avon"
  // Drop a leading town or code: "München - ", "Berlin-Mitte-", "LON-", "Wien, "
  const cityWords = new Set(fold(city).split(/[^a-z0-9]+/).filter(Boolean));
  for (;;) {
    const m = b.match(/^([^-,]+?)\s*[-,]\s*(.+)$/);
    if (!m) break;
    const head = fold(m[1]).trim();
    if (cityWords.has(head) || /^[A-Z]{2,4}\.?$/.test(m[1].trim()) || head.split(/\s+/).every((w) => cityWords.has(w))) b = m[2].trim();
    else break;
  }
  if (!b || b.length > 30 || STREETISH.test(fold(b)) || /non food|restanten|outlet/i.test(b) || fold(city).includes(fold(b))) return '';
  const known = new Set([...words(city), ...words(street)]);
  if (fold(b) === fold(city) || words(b).some((w) => known.has(w)) || compact(street).includes(compact(b))) return '';
  if (isUpper(b)) b = titleCase(b);
  return b;
}

// ---- distance and a simple grid index ----
const CELL = 0.01; // degrees, about 1 km
const key = (lat, lng) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
function meters(aLat, aLng, bLat, bLng) {
  const x = (bLng - aLng) * Math.cos(((aLat + bLat) / 2) * Math.PI / 180);
  return 111200 * Math.sqrt(x * x + (bLat - aLat) ** 2);
}
function makeGrid(items) {
  const grid = new Map();
  for (const it of items) {
    const k = key(it.lat, it.lng);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(it);
  }
  return grid;
}
function near(grid, lat, lng, maxM) {
  const r = Math.ceil(maxM / 111200 / CELL / Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const cLat = Math.floor(lat / CELL), cLng = Math.floor(lng / CELL);
  const out = [];
  for (let i = -r; i <= r; i++) {
    for (let j = -r; j <= r; j++) {
      for (const it of grid.get(`${cLat + i}:${cLng + j}`) || []) {
        const d = meters(lat, lng, it.lat, it.lng);
        if (d <= maxM) out.push([d, it]);
      }
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// ---- download ----
async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'store-list-refresh (GitHub Actions)' }, signal: AbortSignal.timeout(300_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (attempt >= 4) throw new Error(`${url}: ${e.message}`);
      console.warn(`${url}: ${e.message}, trying again in ${attempt * 20} s`);
      await new Promise((r) => setTimeout(r, attempt * 20_000));
    }
  }
}

function toStores(geojson) {
  const stores = [];
  for (const f of geojson.features || []) {
    const p = f.properties || {};
    const cc = String(p['addr:country'] || '').toUpperCase();
    const [lng, lat] = f.geometry?.coordinates || [];
    if (!COUNTRIES.includes(cc) || !p.ref || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const street = formatStreet(p['addr:street_address'] || [p['addr:housenumber'], p['addr:street']].filter(Boolean).join(', '), cc);
    const city = formatCity(p['addr:city'], cc);
    stores.push({
      ref: String(p.ref).trim(),
      name: 'Lidl',
      street,
      city,
      postcode: (p['addr:postcode'] || '').trim(),
      country: cc,
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      district: districtOf(p.branch || '', cc, city, street),
    });
  }
  // One row per store number.
  const seen = new Set();
  return stores.filter((s) => (seen.has(s.ref) ? false : seen.add(s.ref)));
}

const shortOf = (stores) => {
  const n = {};
  for (const s of stores) n[s.country] = (n[s.country] || 0) + 1;
  return COUNTRIES.filter((cc) => (n[cc] || 0) < MIN_SHARE * EXPECTED[cc]).map((cc) => `${cc} (${n[cc] || 0} of about ${EXPECTED[cc]})`);
};

async function download() {
  if (ATP_FILE) return { run: `file ${ATP_FILE}`, stores: toStores(JSON.parse(await readFile(ATP_FILE, 'utf8'))) };
  const history = await getJson(`${RUNS}/history.json`);
  const runs = (history || []).filter((r) => r.end_time).map((r) => r.run_id).reverse().slice(0, 4);
  if (!runs.length) throw new Error('Could not read the list of All The Places runs.');
  for (const run of runs) {
    const geojson = await getJson(`${RUNS}/${run}/output/${SPIDER}.geojson`);
    if (!geojson) { console.warn(`Run ${run} has no Lidl file, trying an older run.`); continue; }
    const stores = toStores(geojson);
    const short = shortOf(stores);
    if (!short.length) return { run, stores };
    console.warn(`Run ${run} looks incomplete for ${short.join(', ')}, trying an older run.`);
  }
  throw new Error('No recent All The Places run has a complete Lidl list. Nothing was changed. Try again next week.');
}

// ---- ids ----
async function assignIds(stores) {
  const idOf = new Map((await readCsv(IDS)).map((r) => [r.ref, r.id]));
  const old = (await readCsv(OUT))
    .map((r) => ({ id: r.id, lat: Number(r.lat), lng: Number(r.lng), country: r.country }))
    .filter((o) => o.id && Number.isFinite(o.lat) && Number.isFinite(o.lng));
  const used = new Set();
  const count = { known: 0, matched: 0, fresh: 0 };

  for (const s of stores) {
    const id = idOf.get(s.ref);
    if (id && !used.has(id)) { s.id = id; used.add(id); count.known++; }
  }
  // Pair the rest with old stores, closest pairs first.
  const grid = makeGrid(old.filter((o) => !used.has(o.id)));
  const pairs = [];
  for (const s of stores) {
    if (s.id) continue;
    for (const [d, o] of near(grid, s.lat, s.lng, MATCH_M)) if (o.country === s.country) pairs.push([d, s, o]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [, s, o] of pairs) {
    if (s.id || used.has(o.id)) continue;
    s.id = o.id; used.add(o.id); count.matched++;
  }
  for (const s of stores) {
    if (s.id) continue;
    let id = `lidl/${s.ref}`;
    while (used.has(id)) id += '-2';
    s.id = id; used.add(id); count.fresh++;
  }
  for (const s of stores) idOf.set(s.ref, s.id);
  const left = old.filter((o) => COUNTRIES.includes(o.country) && !used.has(o.id));
  return { count, idOf, left };
}

// ---- main ----
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');

async function main() {
  const { run, stores } = await download();
  const short = shortOf(stores);
  if (short.length) throw new Error(`The list looks incomplete for ${short.join(', ')}. Nothing was changed.`);
  stores.sort((a, b) => a.country.localeCompare(b.country) || a.city.localeCompare(b.city) || a.street.localeCompare(b.street));

  // Show a neighbourhood only where a town has 2 or more stores.
  const perTown = new Map();
  for (const s of stores) {
    const k = `${s.country}|${fold(s.city)}`;
    perTown.set(k, (perTown.get(k) || 0) + 1);
  }
  for (const s of stores) if (perTown.get(`${s.country}|${fold(s.city)}`) < 2) s.district = '';

  const { count, idOf, left } = await assignIds(stores);

  const header = ['id', 'name', 'street', 'city', 'postcode', 'country', 'lat', 'lng', 'district'];
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, [header.join(','), ...stores.map((s) => header.map((h) => csvCell(String(s[h] ?? ''))).join(','))].join('\n') + '\n');
  const idRows = [...idOf].sort((a, b) => a[0].localeCompare(b[0]));
  await writeFile(IDS, ['ref,id', ...idRows.map(([ref, id]) => `${csvCell(ref)},${csvCell(id)}`)].join('\n') + '\n');

  const report = [
    '# Lidl stores',
    '',
    `Source: All The Places, run ${run}.`,
    '',
    '| Country | Lidl says | In the file | Street and number | Street only | Postcode | Neighbourhood shown |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const cc of COUNTRIES) {
    const rows = stores.filter((s) => s.country === cc);
    const full = rows.filter((s) => /\d|s\/n/i.test(s.street)).length;
    const streetOnly = rows.filter((s) => s.street).length - full;
    report.push(`| ${cc} | ${EXPECTED[cc]} | ${rows.length} | ${full} (${pct(full, rows.length)}) | ${streetOnly} | ${rows.filter((s) => s.postcode).length} | ${rows.filter((s) => s.district).length} |`);
  }
  report.push(
    '',
    `Store ids: ${count.known} kept from the last run, ${count.matched} took the id of the old store at the same place, ${count.fresh} new.`,
    `${left.length} stores of the previous list have no match. After the import they are hidden from the search; their stickers stay on the map.`,
    '',
  );
  const md = report.join('\n');
  await writeFile(REPORT, md);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, md);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
