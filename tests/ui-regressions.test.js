// Regression tests for GitHub issues #35 (circle header branding) and
// #36 (add-item Lookup buttons spinning forever).
//
// The page scripts live inline in HTML files, so these tests extract the
// relevant function blocks from the shipped HTML and run them against a
// minimal DOM stub. That exercises the real code paths (guards, timeouts,
// restore-in-finally) without a browser.

import fs from 'fs';
import path from 'path';
import vm from 'vm';
import assert from 'assert';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.join(__dirname, '..');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        console.log(`[PASS] ${name}`);
        passed++;
    } catch (err) {
        console.error(`[FAIL] ${name}`);
        console.error(err);
        failed++;
    }
}
const delay = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(cond, timeoutMs = 2000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (cond()) return true;
        await delay(10);
    }
    return cond();
}

function sliceBetween(text, startMarker, endMarker) {
    const start = text.indexOf(startMarker);
    assert.ok(start !== -1, `start marker not found: ${startMarker}`);
    const end = text.indexOf(endMarker, start);
    assert.ok(end !== -1, `end marker not found: ${endMarker}`);
    return text.slice(start, end + endMarker.length);
}

function makeEl(id) {
    const classes = new Set(id && id.includes('spinner') ? ['hidden'] : []);
    return {
        id,
        value: '',
        textContent: '',
        className: '',
        innerHTML: '',
        disabled: false,
        title: '',
        href: '',
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, force) => {
                const on = force === undefined ? !classes.has(c) : !!force;
                if (on) classes.add(c); else classes.delete(c);
            },
            contains: (c) => classes.has(c)
        }
    };
}

// ---------------------------------------------------------------------------
// Issue #36: add-item Lookup buttons
// ---------------------------------------------------------------------------
const addItemHtml = fs.readFileSync(path.join(root, 'site/public/add-item.html'), 'utf8');

function buildAddItemSandbox({ dbOverrides = {}, searchCatalogBooks } = {}) {
    const helpers = sliceBetween(addItemHtml,
        '// --- Lookup loading-state helpers (Issue #36) ---',
        '// --- end lookup loading-state helpers ---'
    ).replace('const LOOKUP_UI_TIMEOUT_MS = 15000;', 'const LOOKUP_UI_TIMEOUT_MS = 80;');
    assert.ok(helpers.includes('80'), 'test must shorten the lookup timeout');

    const bookFn = sliceBetween(addItemHtml,
        'async function performBookLookup() {',
        'window.performBookLookup = performBookLookup;');
    const productFn = sliceBetween(addItemHtml,
        'async function performProductLookup(input) {',
        'window.performProductLookup = performProductLookup;');

    const elements = {};
    const calls = {
        applySelectedBook: [],
        renderBookCandidates: [],
        toggleManualBookFields: [],
        applyScannedProductData: []
    };
    const db = {
        cleanIsbn: (q) => String(q).replace(/[^0-9Xx]/gi, ''),
        classifyBarcode: () => ({ kind: 'product' }),
        normalizeGtin: (raw) => {
            const digits = String(raw || '').replace(/\D/g, '');
            return digits.length >= 8
                ? { valid: true, gtin: digits, gtin14: digits }
                : { valid: false, gtin: '', gtin14: null };
        },
        lookupBookMetadata: async () => ({ found: false, source: null, book: null, candidates: [] }),
        lookupProductByBarcode: async () => ({ found: false, product: null }),
        ...dbOverrides
    };
    const context = {
        console,
        setTimeout,
        clearTimeout,
        document: {
            getElementById: (id) => {
                if (!elements[id]) elements[id] = makeEl(id);
                return elements[id];
            }
        },
        searchCatalogBooks: searchCatalogBooks || (async () => []),
        applySelectedBook: (b) => calls.applySelectedBook.push(b),
        renderBookCandidates: (c) => calls.renderBookCandidates.push(c),
        toggleManualBookFields: (...a) => calls.toggleManualBookFields.push(a),
        applyScannedProductData: (norm, product) => calls.applyScannedProductData.push({ norm, product }),
        clearSelectedBook: () => {}
    };
    context.window = { db };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(helpers + '\n' + bookFn + '\n' + productFn, context, { filename: 'add-item-lookup.js' });

    // Mirror the shipped HTML: buttons enabled, labels visible, spinners hidden.
    for (const id of ['book-lookup-btn', 'product-lookup-btn']) context.document.getElementById(id).disabled = false;
    context.document.getElementById('book-lookup-input').value = '9780141439518';
    context.document.getElementById('product-barcode-input').value = '036000291452';
    return { context, elements, calls, db };
}

function assertBookButtonRestored(elements) {
    assert.strictEqual(elements['book-lookup-spinner'].classList.contains('hidden'), true, 'book spinner must be hidden');
    assert.strictEqual(elements['book-lookup-btn-text'].classList.contains('hidden'), false, 'book button label must be visible');
    assert.strictEqual(elements['book-lookup-btn'].disabled, false, 'book button must be re-enabled');
}
function assertProductButtonRestored(elements) {
    assert.strictEqual(elements['product-lookup-spinner'].classList.contains('hidden'), true, 'product spinner must be hidden');
    assert.strictEqual(elements['product-lookup-btn-text'].classList.contains('hidden'), false, 'product button label must be visible');
    assert.strictEqual(elements['product-lookup-btn'].disabled, false, 'product button must be re-enabled');
}

await test('#36 book: cleanIsbn throwing still restores the button (pre-try throw used to strand the spinner)', async () => {
    const { context, elements } = buildAddItemSandbox({
        dbOverrides: { cleanIsbn: () => { throw new Error('boom'); } }
    });
    await context.window.performBookLookup();
    assertBookButtonRestored(elements);
});

await test('#36 book: overall watchdog bounds a slow lookup and late results are ignored', async () => {
    const { context, elements, calls } = buildAddItemSandbox({
        dbOverrides: {
            lookupBookMetadata: async () => {
                await delay(300);
                return { found: true, source: 'open_library', book: { title: 'Late Book' }, candidates: [] };
            }
        }
    });
    const pending = context.window.performBookLookup();
    const restored = await waitFor(() => elements['book-lookup-btn'].disabled === false
        && elements['book-lookup-spinner'].classList.contains('hidden') === false, 1000)
        .then(() => waitFor(() => elements['book-lookup-spinner'].classList.contains('hidden'), 1000));
    assert.ok(restored, 'watchdog must restore the button well before the late result arrives');
    assert.match(elements['book-lookup-status'].textContent, /timed out/i);
    await pending; // let the late (stale) result land
    assert.deepStrictEqual(calls.applySelectedBook, [], 'stale late result must not be applied');
    assertBookButtonRestored(elements);
});

await test('#36 book: repeated clicks while in flight run only one lookup', async () => {
    let metadataCalls = 0;
    const { context, elements } = buildAddItemSandbox({
        dbOverrides: {
            lookupBookMetadata: async () => {
                metadataCalls++;
                await delay(50);
                return { found: false, source: null, book: null, candidates: [] };
            }
        }
    });
    const first = context.window.performBookLookup();
    await context.window.performBookLookup(); // guarded: returns immediately
    await first;
    assert.strictEqual(metadataCalls, 1);
    assertBookButtonRestored(elements);
});

await test('#36 book: successful lookup applies the book and restores the button', async () => {
    const { context, elements, calls } = buildAddItemSandbox({
        dbOverrides: {
            lookupBookMetadata: async () => ({ found: true, source: 'open_library', book: { title: 'Dune' }, candidates: [] })
        }
    });
    await context.window.performBookLookup();
    assert.deepStrictEqual(calls.applySelectedBook, [{ title: 'Dune' }]);
    assertBookButtonRestored(elements);
});

await test('#36 book: empty query shows validation message without touching the spinner', async () => {
    const { context, elements } = buildAddItemSandbox();
    elements['book-lookup-input'].value = '   ';
    await context.window.performBookLookup();
    assert.match(elements['book-lookup-status'].textContent, /Please enter an ISBN/);
    assertBookButtonRestored(elements);
});

await test('#36 product: hard timeout restores the button and offers manual entry', async () => {
    const { context, elements, calls } = buildAddItemSandbox({
        dbOverrides: {
            lookupProductByBarcode: async () => {
                await delay(300);
                return { found: true, product: { name: 'Late Widget' } };
            }
        }
    });
    await context.window.performProductLookup({ barcode: '036000291452' });
    assert.strictEqual(calls.applyScannedProductData.length, 1);
    assert.strictEqual(calls.applyScannedProductData[0].product, null, 'timed-out lookup must not apply the late product');
    assert.match(elements['product-lookup-status'].textContent, /timed out/i);
    assertProductButtonRestored(elements);
});

await test('#36 product: successful lookup applies the product and restores the button', async () => {
    const product = { name: 'Widget', brand: 'Acme' };
    const { context, elements, calls } = buildAddItemSandbox({
        dbOverrides: { lookupProductByBarcode: async () => ({ found: true, product }) }
    });
    await context.window.performProductLookup({ barcode: '036000291452' });
    assert.strictEqual(calls.applyScannedProductData[0].product, product);
    assertProductButtonRestored(elements);
});

await test('#36 product: lookup exception restores the button', async () => {
    const { context, elements, calls } = buildAddItemSandbox({
        dbOverrides: { lookupProductByBarcode: async () => { throw new Error('network down'); } }
    });
    await context.window.performProductLookup({ barcode: '036000291452' });
    assert.strictEqual(calls.applyScannedProductData[0].product, null);
    assertProductButtonRestored(elements);
});

await test('#36 product: repeated clicks while in flight run only one lookup', async () => {
    let productCalls = 0;
    const { context, elements } = buildAddItemSandbox({
        dbOverrides: {
            lookupProductByBarcode: async () => {
                productCalls++;
                await delay(50);
                return { found: false, product: null };
            }
        }
    });
    const first = context.window.performProductLookup({ barcode: '036000291452' });
    await context.window.performProductLookup({ barcode: '036000291452' });
    await first;
    assert.strictEqual(productCalls, 1);
    assertProductButtonRestored(elements);
});

await test('#36 product: invalid barcode never shows the spinner and never calls the lookup', async () => {
    let productCalls = 0;
    const { context, elements } = buildAddItemSandbox({
        dbOverrides: { lookupProductByBarcode: async () => { productCalls++; return { found: false, product: null }; } }
    });
    await context.window.performProductLookup({ barcode: '123' });
    assert.strictEqual(productCalls, 0);
    assert.match(elements['product-lookup-status'].textContent, /valid UPC\/EAN/);
    assertProductButtonRestored(elements);
});

// ---------------------------------------------------------------------------
// Issue #35: circle header branding
// ---------------------------------------------------------------------------
function buildBrandSandbox(html, { search = '', pathname = '/', stored = {} } = {}) {
    const block = sliceBetween(html,
        '// --- Early circle branding (Issue #35) ---',
        '// --- end early circle branding ---');
    const brand = makeEl('header-circle-brand');
    brand.textContent = 'Loading circle…';
    const apple = makeEl('apple-app-title');
    const listeners = {};
    const store = new Map(Object.entries(stored));
    const documentStub = {
        title: 'Share, Instead.',
        getElementById: (id) => (id === 'header-circle-brand' ? brand : id === 'apple-app-title' ? apple : null),
        addEventListener: (ev, fn) => { listeners[ev] = fn; }
    };
    const context = {
        console,
        document: documentStub,
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v))
        },
        URLSearchParams
    };
    context.window = {
        location: { search, pathname },
        RESERVED_CIRCLE_SLUGS: new Set(['index', 'circles', 'add-item', 'circle-detail']),
        db: { urls: { circle: (c) => '/circle-detail?id=' + (c.id || '') } }
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(block, context, { filename: 'early-brand.js' });
    if (listeners.DOMContentLoaded) listeners.DOMContentLoaded();
    return { context, brand, apple, documentStub, store };
}

const circleDetailHtml = fs.readFileSync(path.join(root, 'site/public/circle-detail.html'), 'utf8');
const circleManageHtml = fs.readFileSync(path.join(root, 'site/public/circle-manage.html'), 'utf8');

await test('#35 detail: clean /<slug> URL leads the title and brand with the circle name', async () => {
    const { brand, apple, documentStub } = buildBrandSandbox(circleDetailHtml, { pathname: '/book-club' });
    assert.strictEqual(documentStub.title, 'Book Club - Share, Instead.');
    assert.strictEqual(brand.textContent, 'Book Club');
    assert.strictEqual(apple.attrs.content, 'Book Club');
});

await test('#35 detail: ?name= slug is title-cased when no cache entry exists', async () => {
    const { brand, documentStub } = buildBrandSandbox(circleDetailHtml, { search: '?name=oak-street-readers' });
    assert.strictEqual(documentStub.title, 'Oak Street Readers - Share, Instead.');
    assert.strictEqual(brand.textContent, 'Oak Street Readers');
});

await test('#35 detail: cached circle name (by id) wins over the slug-derived title', async () => {
    const { brand, documentStub } = buildBrandSandbox(circleDetailHtml, {
        search: '?id=circle-42',
        stored: { 'shareInstead:circleBrandById:circle-42': 'The Real Circle Name' }
    });
    assert.strictEqual(documentStub.title, 'The Real Circle Name - Share, Instead.');
    assert.strictEqual(brand.textContent, 'The Real Circle Name');
});

await test('#35 detail: applyCircleBrand caches the resolved circle for the next visit', async () => {
    const { context, store } = buildBrandSandbox(circleDetailHtml, { pathname: '/book-club' });
    context.applyCircleBrand('Book Club', { id: 'c1', slug: 'book-club', name: 'Book Club' });
    assert.strictEqual(store.get('shareInstead:circleBrandBySlug:book-club'), 'Book Club');
    assert.strictEqual(store.get('shareInstead:circleBrandById:c1'), 'Book Club');
});

await test('#35 manage: ?name= fills the (never hidden) brand and Manage title immediately', async () => {
    const { brand, documentStub } = buildBrandSandbox(circleManageHtml, { search: '?name=oak-street-readers' });
    assert.strictEqual(documentStub.title, 'Manage Oak Street Readers - Share, Instead.');
    assert.strictEqual(brand.textContent, 'Oak Street Readers');
    assert.strictEqual(brand.classList.contains('hidden'), false);
});

await test('#35 static: brand anchors start visible with a loading placeholder, not empty/hidden', async () => {
    const detailTag = circleDetailHtml.match(/<a id="header-circle-brand"[^>]*>([^<]*)<\/a>/);
    assert.ok(detailTag, 'circle-detail brand anchor exists');
    assert.ok(detailTag[1].trim().length > 0, 'circle-detail brand must not start empty');

    const manageTag = circleManageHtml.match(/<a id="header-circle-brand"[^>]*>([^<]*)<\/a>/);
    assert.ok(manageTag, 'circle-manage brand anchor exists');
    assert.ok(manageTag[1].trim().length > 0, 'circle-manage brand must not start empty');
    const manageClass = circleManageHtml.match(/<a id="header-circle-brand"[^>]*class="([^"]*)"/);
    assert.ok(manageClass && !manageClass[1].split(/\s+/).includes('hidden'),
        'circle-manage brand must not start hidden');
});

// ---------------------------------------------------------------------------
// Barcode photo capture: SDK availability + never-lose-the-photo guarantees
// ---------------------------------------------------------------------------
await test('photo scan: page loads the Firebase Storage and Functions compat SDKs', async () => {
    // Without these, firebase.storage() / firebase.functions() are undefined:
    // uploadFile silently falls back to a base64 data URL and the backend
    // barcode lookup can never run ("Photo upload failed").
    assert.ok(
        addItemHtml.includes('firebasejs/10.8.0/firebase-storage-compat.js'),
        'add-item.html must load firebase-storage-compat.js'
    );
    assert.ok(
        addItemHtml.includes('firebasejs/10.8.0/firebase-functions-compat.js'),
        'add-item.html must load firebase-functions-compat.js'
    );
    const storageTag = addItemHtml.indexOf('firebase-storage-compat.js');
    const functionsTag = addItemHtml.indexOf('firebase-functions-compat.js');
    const clientTag = addItemHtml.indexOf('<script src="firebase-client.js">');
    assert.ok(storageTag < clientTag && functionsTag < clientTag,
        'compat SDKs must load before firebase-client.js');
});

await test('photo scan: captured photo is attached before any upload or lookup can fail', async () => {
    const fn = sliceBetween(addItemHtml,
        'async function uploadAndLookupBarcodePhoto(inputFile) {',
        'async function captureBarcodePhoto()');
    const attachIdx = fn.indexOf('attachBarcodePhoto(file);');
    const uploadIdx = fn.indexOf('window.db.uploadFile(path, file)');
    assert.ok(attachIdx !== -1, 'photo must be attached to the listing');
    assert.ok(uploadIdx !== -1, 'photo must be uploaded for the backend lookup');
    assert.ok(attachIdx < uploadIdx,
        'attachBarcodePhoto must run before the upload attempt so a failed upload never loses the picture');
    assert.ok(fn.includes('failSoft('),
        'failures must degrade to manual entry with the photo attached, not a hard error');
});

// ---------------------------------------------------------------------------
// Name-based category suggestion in add-item
// ---------------------------------------------------------------------------
await test('category suggestion: bar exists and is hidden by default', async () => {
    const bar = addItemHtml.match(/<div id="category-suggestion"[^>]*class="([^"]*)"/);
    assert.ok(bar, 'category-suggestion bar must exist');
    assert.ok(bar[1].split(/\s+/).includes('hidden'), 'category-suggestion must start hidden');
    assert.ok(addItemHtml.includes('id="category-suggestion-add"'), 'Add button must exist');
    assert.ok(addItemHtml.includes('id="category-suggestion-dismiss"'), 'Dismiss button must exist');
    assert.ok(addItemHtml.includes("getElementById('item-name').addEventListener('input'"),
        'suggestion must listen to the item-name input');
});

await test('category suggestion: name matching picks the most specific taxonomy entry', async () => {
    const fn = sliceBetween(addItemHtml,
        'function escapeRegExp(s) {',
        'function hideCategorySuggestionBar()').replace(/function hideCategorySuggestionBar\(\)\s*$/, '');
    const elements = {};
    const sandbox = {
        selectedCategories: [],
        dismissedCategorySuggestions: new Set(),
        window: {
            db: {
                categoryMatches: (a, b) => a === b,
                CATEGORY_TAXONOMY: {
                    'electronics/computers': {
                        label: 'Electronics & Computers',
                        subcategories: ['laptop', 'laptop sleeve', 'laptop case'],
                        synonyms: ['electronics', 'computers', 'tech']
                    },
                    sports: {
                        label: 'Sports & Recreation',
                        subcategories: ['tennis', 'basketball'],
                        synonyms: ['sports']
                    }
                }
            }
        },
        getEffectiveAllowedCategories: () => ['electronics/computers', 'laptop', 'laptop sleeve', 'laptop case', 'sports', 'tennis', 'basketball'],
        document: { getElementById: (id) => (elements[id] ||= makeEl(id)) }
    };
    vm.createContext(sandbox);
    vm.runInContext(fn, sandbox);

    const sleeve = sandbox.findCategorySuggestion('Giving away my laptop sleeve');
    assert.ok(sleeve, 'should suggest a category for "laptop sleeve"');
    assert.strictEqual(sleeve.value, 'laptop sleeve', 'most specific subcategory must win over plain "laptop"');
    assert.match(sleeve.label, /Electronics & Computers > Laptop Sleeve/);

    const laptop = sandbox.findCategorySuggestion('old laptop needs a new home');
    assert.ok(laptop && laptop.value === 'laptop', 'plain laptop matches the laptop subcategory');

    const racket = sandbox.findCategorySuggestion('tennis racket bag');
    assert.ok(racket && racket.value === 'tennis', 'racket bag should suggest the tennis chip');

    const none = sandbox.findCategorySuggestion('assorted kitchen bits');
    assert.strictEqual(none, null, 'unmatched names must not suggest anything');

    const short = sandbox.findCategorySuggestion('tv');
    assert.strictEqual(short, null, 'names shorter than 3 chars must not suggest');

    sandbox.selectedCategories = ['laptop sleeve'];
    const afterSelect = sandbox.findCategorySuggestion('laptop sleeve');
    assert.ok(!afterSelect || afterSelect.value !== 'laptop sleeve',
        'an already-selected category is never suggested again (falls back to next-best match)');

    sandbox.selectedCategories = [];
    sandbox.dismissedCategorySuggestions.add('laptop sleeve');
    const afterDismiss = sandbox.findCategorySuggestion('laptop sleeve');
    assert.ok(!afterDismiss || afterDismiss.value !== 'laptop sleeve',
        'a dismissed suggestion stays hidden for that category (falls back to next-best match)');
});

console.log(`\nUI regression tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
