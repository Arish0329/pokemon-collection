import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_PATH = path.join(ROOT, 'market-data', 'market_data.json');
const CSV_PATH = path.join(ROOT, 'market-data', 'price_history.csv');
const CATALOG_PATH = path.join(ROOT, 'market-data', 'card_catalog.json');
const REVIEW_PATH = path.join(ROOT, 'market-data', 'apify_review_queue.csv');
const ACTOR_ID = 'phantom_coder~130point-sold-comps-scraper';
const QUERY = 'CHINESE 2000 1ST';
const MAX_RESULTS = 200;
const WAIT_MS = 10_000;
const MAX_WAIT_MS = 15 * 60_000;
const CSV_COLUMNS = [
  'date', 'card_en', 'card_zh', 'grading_company', 'grade', 'psa_grade',
  'price_usd', 'price_twd', 'exchange_rate', 'source', 'source_platform',
  'listed_price_usd', 'actual_price_usd', 'original_price_display', 'sale_type',
  'owned', 'url', 'source_url', 'data_origin', 'reconciled_from', 'rate_basis',
];
const REVIEW_COLUMNS = [
  'review_key', 'run_id', 'skip_reason', 'title', 'marketplace', 'item_id',
  'source_id', 'sold_at', 'sold_price', 'currency', 'original_price', 'sale_type', 'url',
];
const REVIEW_SKIP_REASONS = new Set(['unmatched_card', 'unparsed_grade', 'invalid_sale', 'missing_fx']);

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += char;
  }
  if (cell.length || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  if (!rows.length) return { columns: CSV_COLUMNS, rows: [] };
  const columns = rows.shift().map((value, index) => index === 0 ? value.replace(/^\uFEFF/, '') : value);
  return { columns, rows: rows.filter((values) => values.some((value) => value !== '')) };
}

export function stringifyCsv(columns, rows) {
  const quote = (value) => {
    const text = value == null ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return `${[columns, ...rows].map((row) => row.map(quote).join(',')).join('\r\n')}\r\n`;
}

function patternFor(alias) {
  const escaped = alias.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return /[\p{Script=Han}]/u.test(alias) ? new RegExp(escaped, 'iu') : new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'iu');
}

export function matchCard(title, cards) {
  const candidates = [];
  for (const [key, card] of Object.entries(cards)) {
    const aliases = new Set([card.en, card.zh, key.replaceAll('_', ' ')]);
    for (const alias of aliases) {
      if (!alias || alias.length < 2) continue;
      if (patternFor(alias).test(title)) candidates.push({ key, length: alias.length });
    }
  }
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0]?.key ?? null;
}

export function mergeCatalogCards(cards, catalogCards) {
  const merged = { ...cards };
  for (const card of catalogCards) {
    const { key, ...metadata } = card;
    const existing = merged[key] || {};
    merged[key] = {
      ...existing,
      ...metadata,
      dex: card.cardNo,
      accent: existing.accent || '#c9a227',
      glow: existing.glow || 'rgba(201,162,39,0.12)',
      records: existing.records || [],
    };
  }
  return merged;
}

export function parseGrade(title) {
  const normalized = title.replace(/\bbeckett\b/gi, 'BGS');
  const grader = '(PSA|CGC|BGS|SGC)';
  const number = '(10|9\.5|9|8\.5|8|7\.5|7|6\.5|6|5\.5|5|4\.5|4|3\.5|3|2\.5|2|1\.5|1)';
  const after = new RegExp(`\\b${grader}\\s*#?\\s*${number}\\b`, 'i').exec(normalized);
  const before = new RegExp(`\\b${number}\\s*${grader}\\b`, 'i').exec(normalized);
  const found = after ?? before;
  if (found) {
    const company = (found[1].match(/^(PSA|CGC|BGS|SGC)$/i) ? found[1] : found[2]).toUpperCase();
    const grade = Number(found[1].match(/^\d/) ? found[1] : found[2]);
    return { company, grade };
  }
  if (/\b(raw|ungraded|ungraded card)\b/i.test(title) || /裸卡|未鑑定/.test(title)) return { company: 'RAW', grade: 'RAW' };
  return null;
}

function isAlteredAuthentic(sale) {
  const labels = [sale.title, sale.grade, sale.gradeText, sale.gradeLabel, sale.condition, sale.certification, sale.slabLabel]
    .filter((value) => value != null)
    .map(String);
  if (labels.some((value) => /\baltered[\s/-]*auth(?:entic)?\b|\bauth(?:entic)?[\s/-]*altered\b/i.test(value))) return true;

  const grader = String(sale.gradingCompany ?? sale.grader ?? sale.company ?? '').trim().toUpperCase();
  return grader === 'CGC' && [sale.grade, sale.gradeText, sale.gradeLabel]
    .some((value) => String(value ?? '').trim().toUpperCase() === 'AA');
}

export function canonicalListingKey(sale) {
  const marketplace = String(sale.marketplace ?? '').toLowerCase();
  const itemId = String(sale.itemId ?? '').trim();
  if (marketplace && itemId) return `listing:${marketplace}:${itemId}`;
  const url = String(sale.url ?? '').trim().replace(/[?#].*$/, '').replace(/\/$/, '');
  if (url) return `url:${url.toLowerCase()}`;
  if (sale.sourceId) return `source:${sale.sourceId}`;
  return null;
}

function reviewCsvRecord(sale, runId, reason) {
  const title = String(sale.title ?? '').trim();
  const identity = canonicalListingKey(sale)
    || `fallback:${title.toLowerCase()}|${String(sale.soldAt ?? '')}|${String(sale.soldPrice ?? '')}`;
  return {
    review_key: identity,
    run_id: runId,
    skip_reason: reason,
    title,
    marketplace: sale.marketplace ?? '',
    item_id: sale.itemId ?? '',
    source_id: sale.sourceId ?? '',
    sold_at: sale.soldAt ?? '',
    sold_price: sale.soldPrice ?? '',
    currency: sale.currency ?? '',
    original_price: sale.originalPrice ?? '',
    sale_type: sale.saleType ?? '',
    url: sale.url ?? '',
  };
}

const marketplaceNames = {
  ebay: 'eBay', fanatics: 'Fanatics', goldin: 'Goldin', heritage: 'Heritage',
  pristine: 'Pristine', myslabs: 'MySlabs', cardhobby: 'CardHobby',
};

function makeLegacyTuple(cardKey, record) {
  return [cardKey, record.date, record.company || 'PSA', record.psa, Number(record.usd), record.source]
    .map((value) => String(value ?? '').trim().toLowerCase()).join('|');
}

function existingIndex(data, csvRows, csvColumns) {
  const ids = new Set();
  const legacy = new Set();
  for (const [cardKey, card] of Object.entries(data.cards)) {
    for (const record of card.records) {
      const itemId = record.itemId || record.url?.match(/\/itm\/(\d+)/i)?.[1];
      if (itemId) ids.add(`listing:${String(record.marketplace || record.source || '').toLowerCase().replace('ebay', 'ebay')}:${itemId}`);
      if (record.url) ids.add(`url:${String(record.url).trim().replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase()}`);
      legacy.add(makeLegacyTuple(cardKey, record));
    }
  }
  const idx = Object.fromEntries(csvColumns.map((name, i) => [name, i]));
  for (const row of csvRows) {
    const url = row[idx.url] || row[idx.source_url];
    const itemId = url?.match(/\/itm\/(\d+)/i)?.[1];
    if (itemId) ids.add(`listing:ebay:${itemId}`);
    if (url) ids.add(`url:${url.trim().replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase()}`);
  }
  return { ids, legacy };
}

export function normalizeSale(sale, cards, fxRates) {
  if (sale && isAlteredAuthentic(sale)) return { skip: 'altered_authentic' };
  if (!sale || String(sale.currency).toUpperCase() !== 'USD') return { skip: 'non_usd' };
  const title = String(sale.title ?? '').trim();
  if (!title || !/\b(chinese|china)\b|中文|中國|中国/i.test(title)) return { skip: 'not_chinese_title' };
  if (!/(?:\b2000\b|base\s*set)/i.test(title) || !/(?:\b1st\b|\bfirst\b|1st\s*edition)/i.test(title)) return { skip: 'not_target_set' };
  const cardKey = matchCard(title, cards);
  if (!cardKey) return { skip: 'unmatched_card' };
  const grade = parseGrade(title);
  if (!grade) return { skip: 'unparsed_grade' };
  const soldPrice = Number(sale.soldPrice);
  const date = String(sale.soldAt ?? '').slice(0, 10);
  if (!Number.isFinite(soldPrice) || soldPrice <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { skip: 'invalid_sale' };
  const fx = fxRates.get(date);
  if (!Number.isFinite(fx?.rate)) return { skip: 'missing_fx' };
  const market = String(sale.marketplace ?? '').toLowerCase();
  const source = marketplaceNames[market] ?? market;
  const usd = Math.round(soldPrice * 100) / 100;
  const listed = sale.originalPrice != null && sale.originalPrice !== '' && Number.isFinite(Number(sale.originalPrice))
    ? Number(sale.originalPrice) : usd;
  const record = {
    date,
    psa: grade.grade,
    usd,
    twd: Math.round(usd * fx.rate),
    company: grade.company,
    source,
    url: sale.url || '',
    listed,
    saleType: ({ auction: 'Auction', fixedPrice: 'Fixed Price', bestOfferAccepted: 'Best Offer Accepted' })[sale.saleType] || 'Sale',
    origin: 'apify_130point',
    marketplace: market,
    itemId: sale.itemId || '',
    sourceId: sale.sourceId || '',
    title,
    bids: sale.bids != null && sale.bids !== '' && Number.isFinite(Number(sale.bids)) ? Number(sale.bids) : null,
    currency: 'USD',
    fxRate: fx.rate,
    fxDate: fx.date,
    rateBasis: 'Frankfurter blended reference rate, USD/TWD',
  };
  return { cardKey, record, identity: canonicalListingKey(sale) };
}

function csvRecord(card, record) {
  const label = record.company === 'RAW' ? 'RAW' : `${record.company} ${record.psa}`;
  return {
    date: record.date,
    card_en: card.en,
    card_zh: card.zh,
    grading_company: record.company,
    grade: record.psa,
    psa_grade: label,
    price_usd: record.usd,
    price_twd: record.twd,
    exchange_rate: record.fxRate.toFixed(4),
    source: record.source,
    source_platform: '130point via Apify Actor',
    listed_price_usd: record.listed,
    actual_price_usd: record.usd,
    original_price_display: record.listed !== record.usd ? `$${record.listed.toFixed(2)} USD` : `$${record.usd.toFixed(2)} USD`,
    sale_type: record.saleType,
    owned: '',
    url: record.url,
    source_url: record.url,
    data_origin: 'apify_130point',
    reconciled_from: 'Apify dataset; deduplicated by listing ID',
    rate_basis: `${record.rateBasis}; rate date ${record.fxDate}`,
  };
}

function csvRowsHaveTuple(csvRows, columns, cardKey, card, record) {
  const ix = Object.fromEntries(columns.map((name, i) => [name, i]));
  const date = record.date;
  const company = record.company;
  const grade = String(record.psa);
  const usd = String(record.usd);
  const source = record.source.toLowerCase();
  return csvRows.some((row) => row[ix.date] === date
    && String(row[ix.card_en] || '').toLowerCase() === String(card.en).toLowerCase()
    && String(row[ix.grading_company] || 'PSA').toUpperCase() === company
    && String(row[ix.grade]) === grade
    && Number(row[ix.price_usd]) === Number(usd)
    && String(row[ix.source] || '').toLowerCase() === source);
}

function getFxRateMap(rows, startDate, endDate) {
  const daily = new Map(rows.map((row) => [row.date, Number(row.rate)]));
  const result = new Map();
  let carry = null;
  const dates = [...daily.keys()].sort();
  let cursor = 0;
  for (let time = Date.parse(`${startDate}T00:00:00Z`); time <= Date.parse(`${endDate}T00:00:00Z`); time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10);
    while (cursor < dates.length && dates[cursor] <= date) {
      carry = { date: dates[cursor], rate: daily.get(dates[cursor]) };
      cursor += 1;
    }
    if (carry) result.set(date, carry);
  }
  return result;
}

async function fetchFxRates(sales) {
  const dates = sales.map((sale) => String(sale.soldAt ?? '').slice(0, 10)).filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
  if (!dates.length) return new Map();
  const from = new Date(Date.parse(`${dates[0]}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const to = new Date().toISOString().slice(0, 10);
  const url = new URL('https://api.frankfurter.dev/v2/rates');
  url.search = new URLSearchParams({ from, to, base: 'USD', quotes: 'TWD' });
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`FX reference service returned HTTP ${response.status}`);
  const payload = await response.json();
  if (!Array.isArray(payload) || !payload.length) throw new Error('No historical USD/TWD reference rates were returned');
  return getFxRateMap(payload, from, to);
}

async function runActor(token) {
  const url = new URL(`https://api.apify.com/v2/acts/${ACTOR_ID}/runs`);
  url.searchParams.set('token', token);
  url.searchParams.set('maxTotalChargeUsd', '0.75');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      queries: [QUERY],
      sortBy: 'recent',
      maxResultsPerQuery: MAX_RESULTS,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Apify could not start the Actor (HTTP ${response.status})`);
  const { data } = await response.json();
  if (!data?.id || !data?.defaultDatasetId) throw new Error('Apify response did not include run/dataset IDs');
  const started = Date.now();
  let run = data;
  while (!['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(run.status)) {
    if (Date.now() - started > MAX_WAIT_MS) throw new Error('Actor run exceeded the 15-minute wait limit');
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    const statusUrl = new URL(`https://api.apify.com/v2/actor-runs/${run.id}`);
    statusUrl.searchParams.set('token', token);
    const statusResponse = await fetch(statusUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if (!statusResponse.ok) throw new Error(`Could not check Apify run status (HTTP ${statusResponse.status})`);
    run = (await statusResponse.json()).data;
  }
  if (run.status !== 'SUCCEEDED') throw new Error(`Apify Actor finished with status ${run.status}`);
  return { runId: run.id, sales: await fetchDataset(token, run.defaultDatasetId) };
}

async function fetchDataset(token, datasetId) {
  const datasetUrl = new URL(`https://api.apify.com/v2/datasets/${datasetId}/items`);
  datasetUrl.searchParams.set('token', token);
  datasetUrl.searchParams.set('format', 'json');
  datasetUrl.searchParams.set('clean', 'true');
  const datasetResponse = await fetch(datasetUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
  if (!datasetResponse.ok) throw new Error(`Could not read Apify dataset (HTTP ${datasetResponse.status})`);
  const sales = await datasetResponse.json();
  if (!Array.isArray(sales)) throw new Error('Apify dataset response was not a JSON array');
  return sales;
}

async function fetchExistingRun(token, runId) {
  const runUrl = new URL(`https://api.apify.com/v2/actor-runs/${encodeURIComponent(runId)}`);
  runUrl.searchParams.set('token', token);
  const response = await fetch(runUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Could not read the initial Apify run (HTTP ${response.status})`);
  const { data: run } = await response.json();
  if (run?.status !== 'SUCCEEDED' || !run.defaultDatasetId) throw new Error('The initial Apify run is not successful or has no dataset');
  return { runId: run.id, sales: await fetchDataset(token, run.defaultDatasetId) };
}

function shouldSkip(data, force) {
  if (force || !data.apifySync?.lastSuccessfulAt) return false;
  const last = Date.parse(data.apifySync.lastSuccessfulAt);
  return Number.isFinite(last) && Date.now() - last < 72 * 60 * 60 * 1000;
}

export async function sync({ token = process.env.APIFY_API_TOKEN, force = process.env.FORCE_SYNC === 'true' } = {}) {
  if (!token) throw new Error('APIFY_API_TOKEN is not configured');
  const data = JSON.parse(await fs.readFile(DATA_PATH, 'utf8'));
  if (shouldSkip(data, force)) {
    console.log('Skipping: last successful sync was less than 72 hours ago.');
    return { skipped: true };
  }
  const catalog = JSON.parse(await fs.readFile(CATALOG_PATH, 'utf8'));
  data.cards = mergeCatalogCards(data.cards, catalog.cards || []);
  const seedRunId = process.env.APIFY_SEED_RUN_ID;
  const result = !data.apifySync?.lastSuccessfulAt && seedRunId
    ? await fetchExistingRun(token, seedRunId)
    : await runActor(token);
  const { runId, sales } = result;
  const fxRates = await fetchFxRates(sales);
  const { columns, rows: csvRows } = parseCsv(await fs.readFile(CSV_PATH, 'utf8'));
  let reviewRows = [];
  try {
    reviewRows = parseCsv(await fs.readFile(REVIEW_PATH, 'utf8')).rows;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const reviewIndexes = Object.fromEntries(REVIEW_COLUMNS.map((name, i) => [name, i]));
  const reviewKeys = new Set(reviewRows.map((row) => row[reviewIndexes.review_key]).filter(Boolean));
  const indexes = existingIndex(data, csvRows, columns);
  let inserted = 0;
  const skipped = {};
  const additions = [];
  for (const sale of sales) {
    const normalized = normalizeSale(sale, data.cards, fxRates);
    if (normalized.skip) {
      skipped[normalized.skip] = (skipped[normalized.skip] || 0) + 1;
      if (REVIEW_SKIP_REASONS.has(normalized.skip)) {
        const review = reviewCsvRecord(sale, runId, normalized.skip);
        if (!reviewKeys.has(review.review_key)) {
          reviewRows.push(REVIEW_COLUMNS.map((column) => review[column] ?? ''));
          reviewKeys.add(review.review_key);
        }
      }
      continue;
    }
    const { cardKey, record, identity } = normalized;
    const key = makeLegacyTuple(cardKey, record);
    if ((identity && indexes.ids.has(identity)) || indexes.legacy.has(key)
      || csvRowsHaveTuple(csvRows, columns, cardKey, data.cards[cardKey], record)) {
      skipped.duplicate = (skipped.duplicate || 0) + 1;
      continue;
    }
    if (identity) indexes.ids.add(identity);
    data.cards[cardKey].records.push(record);
    const rowObject = csvRecord(data.cards[cardKey], record);
    additions.push(columns.map((column) => rowObject[column] ?? ''));
    inserted += 1;
  }
  for (const card of Object.values(data.cards)) {
    card.records.sort((a, b) => b.date.localeCompare(a.date) || (a.sourceId || '').localeCompare(b.sourceId || ''));
  }
  data.recordCount = Object.values(data.cards).reduce((sum, card) => sum + card.records.length, 0);
  data.generatedAt = new Date().toISOString();
  data.apifySync = {
    lastSuccessfulAt: new Date().toISOString(),
    runId,
    query: QUERY,
    received: sales.length,
    inserted,
    skipped,
  };
  await fs.writeFile(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.writeFile(CSV_PATH, stringifyCsv(columns, [...csvRows, ...additions]), 'utf8');
  await fs.writeFile(REVIEW_PATH, stringifyCsv(REVIEW_COLUMNS, reviewRows), 'utf8');
  console.log(JSON.stringify({ runId, received: sales.length, inserted, skipped, recordCount: data.recordCount }, null, 2));
  return { runId, received: sales.length, inserted, skipped };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  sync({ force: process.argv.includes('--force') || process.env.FORCE_SYNC === 'true' })
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
