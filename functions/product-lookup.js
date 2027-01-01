/**
 * Product Barcode Lookup Module
 *
 * Resolves a scanned product barcode (GTIN: GTIN-8 / UPC-A / EAN-13 /
 * GTIN-14, or UPC-E) to product metadata. Sources, in order:
 *   1. Canonical `products` catalog (written by findOrCreateProduct)
 *   2. Open Food Facts   (world.openfoodfacts.org, no API key)
 *   3. Open Products Facts (world.openproductsfacts.org, no API key)
 * Results are cached in memory and in Firestore (`product_lookup_cache`),
 * mirroring the book lookup caching strategy.
 */

import { normalizeGtin } from './catalog.js';

const CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 24h
const MEMORY_CACHE = new Map();

const OFF_BASE = 'https://world.openfoodfacts.org';
const OPF_BASE = 'https://world.openproductsfacts.org';
const FIELDS = 'code,product_name,generic_name,brands,categories_tags,image_url,quantity';

function toHttps(url) {
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (trimmed.startsWith('http://')) return 'https://' + trimmed.substring(7);
    return trimmed.startsWith('https://') ? trimmed : null;
}

/**
 * Fetches and normalizes one product from an Open Facts API host.
 * @param {string} baseUrl OFF or OPF base URL
 * @param {string} code barcode digits as scanned
 * @param {Function} fetchFn
 * @returns {Promise<Object|null>} normalized product or null when not found
 */
export async function fetchOpenFactsProduct(baseUrl, code, fetchFn = globalThis.fetch) {
    try {
        const url = `${baseUrl}/api/v2/product/${encodeURIComponent(code)}.json?fields=${FIELDS}`;
        const res = await fetchFn(url, {
            headers: { 'User-Agent': 'ShareInstead/1.0 (neighborhood-sharing app)' }
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        if (!data || data.status !== 1 || !data.product) return null;

        const p = data.product;
        const name = (p.product_name && String(p.product_name).trim())
            || (p.generic_name && String(p.generic_name).trim())
            || null;
        if (!name) return null;

        const brand = (p.brands && String(p.brands).split(',').map(s => s.trim()).filter(Boolean)[0]) || null;
        const categories = Array.isArray(p.categories_tags)
            ? p.categories_tags.map(c => String(c).replace(/^en:/, '').trim()).filter(Boolean).slice(0, 10)
            : [];

        return {
            name,
            brand,
            image_url: toHttps(p.image_url),
            description: null,
            quantity: p.quantity ? String(p.quantity).trim() : null,
            categories,
            source: baseUrl === OFF_BASE ? 'open_food_facts' : 'open_products_facts'
        };
    } catch (e) {
        return null;
    }
}

/**
 * Looks up product metadata by barcode, consulting the canonical catalog
 * first and then falling back to Open Food Facts / Open Products Facts.
 * @param {{ gtin?: string, barcode?: string, actorId?: string|null }} params
 * @param {{ fetchFn?: Function, db?: Object }} [options]
 * @returns {Promise<{ found: boolean, source: string|null, product: Object|null, gtin14: string|null, error?: string }>}
 */
export async function lookupProductByBarcode({ gtin, barcode, actorId } = {}, { fetchFn = globalThis.fetch, db = null } = {}) {
    void actorId;
    const norm = normalizeGtin(gtin || barcode || '');
    if (!norm.valid) {
        return {
            found: false,
            source: null,
            product: null,
            gtin14: null,
            error: 'Please provide a valid product barcode (UPC/EAN).'
        };
    }

    const cacheKey = `gtin_${norm.gtin14}`;

    // 1. In-memory cache
    const memCached = MEMORY_CACHE.get(cacheKey);
    if (memCached && (Date.now() - memCached.timestamp < CACHE_TTL_MS)) {
        return memCached.data;
    }

    // 2. Canonical catalog (products written by findOrCreateProduct)
    if (db) {
        try {
            const doc = await db.collection('products').doc(cacheKey).get();
            if (doc.exists) {
                const data = doc.data();
                const result = {
                    found: true,
                    source: 'catalog',
                    gtin14: norm.gtin14,
                    product: {
                        id: doc.id,
                        name: data.name || null,
                        brand: data.brand || null,
                        gtin: data.gtin || norm.gtin,
                        gtin14: data.gtin_14 || norm.gtin14,
                        image_url: data.image_url || null,
                        description: data.description || null,
                        quantity: data.quantity || null,
                        categories: Array.isArray(data.categories) ? data.categories : [],
                        source: 'catalog'
                    }
                };
                MEMORY_CACHE.set(cacheKey, { timestamp: Date.now(), data: result });
                return result;
            }
        } catch (e) {
            // Non-blocking catalog read error
        }

        // 3. Persistent lookup cache
        try {
            const cacheDoc = await db.collection('product_lookup_cache').doc(cacheKey).get();
            if (cacheDoc.exists) {
                const cachedData = cacheDoc.data();
                if (cachedData && cachedData.result) {
                    MEMORY_CACHE.set(cacheKey, { timestamp: Date.now(), data: cachedData.result });
                    return cachedData.result;
                }
            }
        } catch (e) {
            // Non-blocking cache read error
        }
    }

    // 4. External sources: Open Food Facts, then Open Products Facts.
    // OFF accepts the barcode as scanned; also try the GTIN-14 form.
    const codesToTry = [...new Set([norm.gtin, norm.gtin14].filter(Boolean))];
    let product = null;
    for (const code of codesToTry) {
        product = await fetchOpenFactsProduct(OFF_BASE, code, fetchFn);
        if (product) break;
    }
    if (!product) {
        for (const code of codesToTry) {
            product = await fetchOpenFactsProduct(OPF_BASE, code, fetchFn);
            if (product) break;
        }
    }

    const response = product
        ? {
            found: true,
            source: product.source,
            gtin14: norm.gtin14,
            product: { ...product, gtin: norm.gtin, gtin14: norm.gtin14 }
        }
        : { found: false, source: null, product: null, gtin14: norm.gtin14 };

    // 5. Cache found responses (misses are not cached so a product added
    // later upstream can still be discovered).
    if (response.found) {
        MEMORY_CACHE.set(cacheKey, { timestamp: Date.now(), data: response });
        if (db) {
            try {
                await db.collection('product_lookup_cache').doc(cacheKey).set({
                    result: response,
                    cached_at: new Date()
                });
            } catch (e) {
                // Non-blocking cache write error
            }
        }
    }

    return response;
}
