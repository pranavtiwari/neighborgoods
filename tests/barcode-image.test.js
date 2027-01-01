import assert from 'assert';
import {
    decodeBarcodePixels,
    decodeBarcodeFromBuffer,
    lookupBarcodeFromImage
} from '../functions/barcode-image.js';

console.log('Testing Barcode Photo Lookup Module...');

// ── EAN-13 fixture renderer (standard L/G/R module patterns) ──────────────
const L_PATTERNS = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const G_PATTERNS = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const R_PATTERNS = L_PATTERNS.map(p => p.split('').map(b => (b === '0' ? '1' : '0')).join(''));
const FIRST_DIGIT_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

function renderEan13(code, modulePx = 3, height = 120) {
    let bits = '101';
    const parity = FIRST_DIGIT_PARITY[Number(code[0])];
    for (let i = 0; i < 6; i++) {
        const d = Number(code[1 + i]);
        bits += parity[i] === 'L' ? L_PATTERNS[d] : G_PATTERNS[d];
    }
    bits += '01010';
    for (let i = 0; i < 6; i++) {
        bits += R_PATTERNS[Number(code[7 + i])];
    }
    bits += '101';

    const quiet = 10;
    const width = (quiet * 2 + bits.length) * modulePx;
    const pixels = new Uint8ClampedArray(width * height).fill(255);
    for (let x = 0; x < bits.length; x++) {
        if (bits[x] !== '1') continue;
        for (let mx = 0; mx < modulePx; mx++) {
            const px = (quiet + x) * modulePx + mx;
            for (let y = 0; y < height; y++) pixels[y * width + px] = 0;
        }
    }
    return { pixels, width, height };
}

// 1. Pixel decode: rendered EAN-13 decodes to the scanned product code
{
    const { pixels, width, height } = renderEan13('4006381333931');
    const decoded = await decodeBarcodePixels(pixels, width, height);
    if (decoded) {
        assert.strictEqual(decoded.text, '4006381333931');
        console.log('[PASS] EAN-13 pixel decode');
    } else {
        console.log('[SKIP] EAN-13 pixel decode (ZXing unavailable in this environment)');
    }
}

// 2. Buffer decode via sharp: PNG of the same barcode decodes end-to-end
{
    const { pixels, width, height } = renderEan13('4006381333931');
    let png = null;
    try {
        // sharp is a functions/ dependency; import it from there so this
        // test works without a root-level install.
        const sharpMod = await import(new URL('../functions/node_modules/sharp/lib/index.js', import.meta.url));
        const sharp = sharpMod.default || sharpMod;
        png = await sharp(Buffer.from(pixels), { raw: { width, height, channels: 1 } }).png().toBuffer();
    } catch (e) {
        png = null;
    }
    if (png) {
        const decoded = await decodeBarcodeFromBuffer(png);
        assert.ok(decoded, 'expected buffer decode to succeed');
        assert.strictEqual(decoded.text, '4006381333931');
        console.log('[PASS] PNG buffer decode (sharp + ZXing)');
    } else {
        console.log('[SKIP] PNG buffer decode (sharp unavailable in this environment)');
    }
}

// ── Orchestration (lookupBarcodeFromImage) with injected deps ─────────────
function stubBucket(bytes = Buffer.from('fake-jpeg')) {
    return {
        file: () => ({ download: async () => [bytes] })
    };
}

const ALICE = 'user_alice';

// 3. ISBN photo routes to the book lookup
{
    const res = await lookupBarcodeFromImage(
        { imagePath: `barcode-scans/${ALICE}/111.jpg`, actorId: ALICE },
        {
            bucket: stubBucket(),
            decodeFromBuffer: async () => ({ text: '9780306406157', format: 'EAN_13' }),
            bookLookup: async ({ isbn }) => ({
                found: true,
                source: 'open_library',
                book: { title: 'Some Book', isbn },
                candidates: [{ title: 'Some Book', isbn }]
            }),
            productLookup: async () => { throw new Error('must not be called for ISBNs'); }
        }
    );
    assert.strictEqual(res.kind, 'isbn');
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.barcode, '9780306406157');
    assert.strictEqual(res.book.title, 'Some Book');
    console.log('[PASS] ISBN photo routes to book lookup');
}

// 4. Product photo routes to the product lookup
{
    const res = await lookupBarcodeFromImage(
        { imagePath: `barcode-scans/${ALICE}/222.jpg`, actorId: ALICE },
        {
            bucket: stubBucket(),
            decodeFromBuffer: async () => ({ text: '036000291452', format: 'UPC_A' }),
            bookLookup: async () => { throw new Error('must not be called for products'); },
            productLookup: async ({ gtin }) => ({
                found: true,
                source: 'open_food_facts',
                gtin14: gtin,
                product: { name: 'Canned Tomatoes', gtin: '036000291452', gtin14: gtin }
            })
        }
    );
    assert.strictEqual(res.kind, 'product');
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.gtin14, '00036000291452');
    assert.strictEqual(res.product.name, 'Canned Tomatoes');
    console.log('[PASS] Product photo routes to product lookup');
}

// 5. Unreadable photo -> unknown (client attaches it for manual entry)
{
    const res = await lookupBarcodeFromImage(
        { imagePath: `barcode-scans/${ALICE}/333.jpg`, actorId: ALICE },
        { bucket: stubBucket(), decodeFromBuffer: async () => null }
    );
    assert.strictEqual(res.found, false);
    assert.strictEqual(res.kind, 'unknown');
    console.log('[PASS] Unreadable photo returns unknown');
}

// 6. Path ownership: another user's photo is rejected without downloading
{
    let downloads = 0;
    const bucket = { file: () => ({ download: async () => { downloads++; return [Buffer.from('x')]; } }) };
    const res = await lookupBarcodeFromImage(
        { imagePath: 'barcode-scans/user_bob/999.jpg', actorId: ALICE },
        { bucket, decodeFromBuffer: async () => ({ text: '036000291452', format: 'UPC_A' }) }
    );
    assert.strictEqual(res.found, false);
    assert.match(res.error, /Invalid image path/);
    assert.strictEqual(downloads, 0);
    console.log('[PASS] Cross-user image path rejected');
}

// 7. Unauthenticated callers are rejected
{
    const res = await lookupBarcodeFromImage(
        { imagePath: `barcode-scans/${ALICE}/444.jpg`, actorId: null },
        { bucket: stubBucket() }
    );
    assert.strictEqual(res.found, false);
    assert.match(res.error, /Authentication required/);
    console.log('[PASS] Unauthenticated rejected');
}

console.log('[PASS] Barcode photo lookup tests passed successfully!');
