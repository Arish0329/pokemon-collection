import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalListingKey, fetchDataset, matchCard, mergeCatalogCards, normalizeSale, parseCsv, parseGrade, shouldUseSeedDataset, stringifyCsv } from './apify-market-sync.mjs';

const cards = {
  charizard: { en: 'Charizard', zh: '噴火龍' },
  mew: { en: 'Mew', zh: '夢幻' },
  mew_ex: { en: 'Mew EX', zh: '夢幻EX' },
  nidorino: { en: 'Nidorino', zh: '尼多力諾' },
};

test('matches English and Chinese card names, preferring the specific name', () => {
  assert.equal(matchCard('2000 Pokemon Chinese Base Set Mew EX PSA 9 1st Edition', cards), 'mew_ex');
  assert.equal(matchCard('中國寶可夢噴火龍 PSA 9 一版', cards), 'charizard');
  assert.equal(matchCard('2000 Pokemon Chinese Charizard PSA 9 1st Edition', cards), 'charizard');
});

test('merges the card catalog without replacing existing sale history', () => {
  const history = [{ date: '2026-01-01', usd: 123 }];
  const merged = mergeCatalogCards({ charizard: { en: 'Charizard', records: history, accent: '#ff0000' } }, [
    { key: 'charizard', cardNo: 4, pokedexNo: 6, en: 'Charizard', zh: '噴火龍', icon: 'images/004.png' },
    { key: 'magnemite', cardNo: 53, pokedexNo: 81, en: 'Magnemite', zh: '小磁怪', icon: 'images/053-magnemite.png' },
  ]);
  assert.equal(merged.charizard.cardNo, 4);
  assert.equal(merged.charizard.dex, 4);
  assert.equal(merged.charizard.accent, '#ff0000');
  assert.deepEqual(merged.charizard.records, history);
  assert.equal(merged.magnemite.cardNo, 53);
  assert.deepEqual(merged.magnemite.records, []);
});

test('parses graders whether the grade comes before or after the company', () => {
  assert.deepEqual(parseGrade('Chinese Charizard CGC 8.5 1st Edition'), { company: 'CGC', grade: 8.5 });
  assert.deepEqual(parseGrade('2000 Pokemon Chinese Base Set 1st Edition Sandshrew CGC GEM MINT 10'), { company: 'CGC', grade: 10 });
  assert.deepEqual(parseGrade('2000 Pokemon Chinese Base Set 1st Edition Nidorino PSA MINT 9'), { company: 'PSA', grade: 9 });
  assert.deepEqual(parseGrade('2000 Pokemon Chinese Base Set 1st Edition BGS NM-MT 8.5'), { company: 'BGS', grade: 8.5 });
  assert.deepEqual(parseGrade('Charizard 9 PSA Chinese 1st Edition'), { company: 'PSA', grade: 9 });
  assert.deepEqual(parseGrade('Chinese Charizard Raw card 1st Edition'), { company: 'RAW', grade: 'RAW' });
  assert.equal(parseGrade('Chinese Charizard 1st Edition'), null);
});

test('normalizes a sale whose grade label appears between grader and grade number', () => {
  const sale = {
    title: '2000 Pokemon Chinese Base Set 1st Edition 37 Nidorino PSA MINT 9',
    currency: 'USD', soldPrice: 50, marketplace: 'goldin', itemId: 'goldin-1',
    soldAt: '2026-11-23T10:00:00Z',
  };
  const result = normalizeSale(sale, cards, new Map([['2026-11-23', { date: '2026-11-20', rate: 32.5 }]]));
  assert.equal(result.cardKey, 'nidorino');
  assert.equal(result.record.company, 'PSA');
  assert.equal(result.record.psa, 9);
});

test('normalizes only validated USD Chinese 2000 first-edition sales', () => {
  const sale = {
    title: '2000 Pokemon Chinese Base Set 1st Edition Charizard PSA 9',
    currency: 'USD', soldPrice: 260.45, originalPrice: 300, marketplace: 'ebay',
    itemId: '12345', sourceId: 'EBAY-v1|12345|0', soldAt: '2026-11-23T10:00:00Z',
    saleType: 'bestOfferAccepted', url: 'https://www.ebay.com/itm/12345',
  };
  const result = normalizeSale(sale, cards, new Map([['2026-11-23', { date: '2026-11-20', rate: 32.5 }]]));
  assert.equal(result.cardKey, 'charizard');
  assert.equal(result.record.twd, 8465);
  assert.equal(result.record.listed, 300);
  assert.equal(result.identity, 'listing:ebay:12345');
  assert.equal(normalizeSale({ ...sale, currency: 'AUD' }, cards, new Map()).skip, 'non_usd');
});

test('excludes Altered Authentic slabs and CGC AA grades', () => {
  const baseSale = {
    title: '2000 Pokemon Chinese Base Set 1st Edition Charizard CGC 9',
    currency: 'USD', soldPrice: 100, marketplace: 'ebay', itemId: 'altered-1',
    soldAt: '2026-11-23T10:00:00Z',
  };
  const fx = new Map([['2026-11-23', { date: '2026-11-20', rate: 32.5 }]]);
  assert.equal(normalizeSale({ ...baseSale, title: `${baseSale.title} ALTERED AUTH` }, cards, fx).skip, 'altered_authentic');
  assert.equal(normalizeSale({ ...baseSale, grade: 'AA', gradingCompany: 'CGC' }, cards, fx).skip, 'altered_authentic');
  assert.equal(normalizeSale({ ...baseSale, gradeLabel: 'Authentic Altered' }, cards, fx).skip, 'altered_authentic');
});

test('round-trips CSV values containing commas and quotes', () => {
  const columns = ['title', 'value'];
  const text = stringifyCsv(columns, [['Card, PSA "9"', 123]]);
  assert.deepEqual(parseCsv(text), { columns, rows: [['Card, PSA "9"', '123']] });
});

test('uses marketplace item IDs as stable duplicate identities', () => {
  assert.equal(canonicalListingKey({ marketplace: 'ebay', itemId: '123' }), 'listing:ebay:123');
});

test('reads the existing seed dataset directly without looking up its run', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl;
  globalThis.fetch = async (url) => {
    requestedUrl = new URL(url);
    return new Response(JSON.stringify([{ itemId: '123' }]), { status: 200 });
  };
  try {
    const items = await fetchDataset('test-token', 'seed-dataset-123');
    assert.deepEqual(items, [{ itemId: '123' }]);
    assert.equal(requestedUrl.pathname, '/v2/datasets/seed-dataset-123/items');
    assert.equal(requestedUrl.searchParams.get('format'), 'json');
    assert.equal(requestedUrl.searchParams.get('token'), 'test-token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reprocess mode selects the saved seed dataset after a successful prior sync', () => {
  assert.equal(shouldUseSeedDataset({ hasSuccessfulSync: true, seedDatasetId: 'seed-123', reprocessSeed: true }), true);
  assert.equal(shouldUseSeedDataset({ hasSuccessfulSync: true, seedDatasetId: 'seed-123' }), false);
  assert.equal(shouldUseSeedDataset({ hasSuccessfulSync: false, seedDatasetId: 'seed-123' }), true);
  assert.equal(shouldUseSeedDataset({ hasSuccessfulSync: true, seedDatasetId: '' , reprocessSeed: true }), false);
});
