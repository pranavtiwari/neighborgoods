import assert from 'assert';
import { lookupProductByBarcode, fetchOpenFactsProduct } from '../functions/product-lookup.js';

console.log('Testing Product Barcode Lookup Module...');

function mockFetch(routes) {
    return async (url) => {
        for (const [match, body] of routes) {
            if (url.includes(match)) {
                return { ok: true, json: async () => body };
            }
        }
        return { ok: true, json: async () => ({ status: 0 }) };
    };
}

const offFound = {
    status: 1,
    product: {
        code: '036000291452',
        product_name: 'Canned Tomatoes',
        generic_name: 'Tomatoes',
        brands: 'Acme Foods',
        categories_tags: ['en:canned-tomatoes', 'en:vegetables'],
        image_url: 'http://images.openfoodfacts.org/tomatoes.jpg',
        quantity: '400 g'
    }
};

// 1. Open Food Facts hit, normalized (http image upgraded to https)
{
    const fetchFn = mockFetch([['world.openfoodfacts.org', offFound]]);
    const res = await lookupProductByBarcode({ gtin: '036000291452' }, { fetchFn });
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.source, 'open_food_facts');
    assert.strictEqual(res.gtin14, '00036000291452');
    assert.strictEqual(res.product.name, 'Canned Tomatoes');
    assert.strictEqual(res.product.brand, 'Acme Foods');
    assert.strictEqual(res.product.image_url, 'https://images.openfoodfacts.org/tomatoes.jpg');
    assert.strictEqual(res.product.quantity, '400 g');
    assert.deepStrictEqual(res.product.categories, ['canned-tomatoes', 'vegetables']);
    console.log('[PASS] Open Food Facts lookup');
}

// 2. Miss on OFF falls back to Open Products Facts
{
    const opfFound = {
        status: 1,
        product: {
            code: '4006381333931',
            product_name: 'Cordless Drill',
            brands: 'ToolCo',
            image_url: 'https://images.openproductsfacts.org/drill.jpg'
        }
    };
    const fetchFn = mockFetch([['world.openproductsfacts.org', opfFound]]);
    const res = await lookupProductByBarcode({ gtin: '4006381333931' }, { fetchFn });
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.source, 'open_products_facts');
    assert.strictEqual(res.product.name, 'Cordless Drill');
    console.log('[PASS] Open Products Facts fallback');
}

// 3. Not found anywhere (distinct GTIN: results are cached per GTIN)
{
    const fetchFn = mockFetch([]);
    const res = await lookupProductByBarcode({ gtin: '96385074' }, { fetchFn });
    assert.strictEqual(res.found, false);
    assert.strictEqual(res.product, null);
    assert.strictEqual(res.gtin14, '00000096385074');
    console.log('[PASS] Not-found result');
}

// 4. Invalid barcode short-circuits without fetching
{
    let calls = 0;
    const fetchFn = async () => { calls++; return { ok: true, json: async () => ({ status: 1, product: {} }) }; };
    const res = await lookupProductByBarcode({ gtin: '036000291453' }, { fetchFn });
    assert.strictEqual(res.found, false);
    assert.match(res.error, /valid product barcode/);
    assert.strictEqual(calls, 0);
    console.log('[PASS] Invalid barcode rejected without fetch');
}

// 5. Canonical catalog hit via db stub (no external fetch)
{
    const fakeDb = {
        collection: (name) => ({
            doc: (id) => ({
                get: async () => name === 'products' && id === 'gtin_05901234123457'
                    ? {
                        exists: true,
                        id,
                        data: () => ({
                            name: 'Catalog Widget',
                            brand: 'CatalogCo',
                            gtin: '5901234123457',
                            gtin_14: '05901234123457',
                            image_url: null,
                            description: null,
                            categories: []
                        })
                    }
                    : { exists: false, data: () => null }
            })
        })
    };
    let calls = 0;
    const fetchFn = async () => { calls++; return { ok: true, json: async () => ({ status: 0 }) }; };
    const res = await lookupProductByBarcode({ gtin: '5901234123457' }, { fetchFn, db: fakeDb });
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.source, 'catalog');
    assert.strictEqual(res.product.name, 'Catalog Widget');
    assert.strictEqual(calls, 0);
    console.log('[PASS] Canonical catalog hit');
}

// 6. fetchOpenFactsProduct returns null for status 0
{
    const fetchFn = mockFetch([]);
    const out = await fetchOpenFactsProduct('https://world.openfoodfacts.org', '036000291452', fetchFn);
    assert.strictEqual(out, null);
    console.log('[PASS] fetchOpenFactsProduct miss');
}

console.log('[PASS] Product barcode lookup tests passed successfully!');
