/**
 * Barcode Photo Lookup Module
 *
 * Backend half of "take a picture of the barcode": the client uploads a
 * photo of an ISBN/product barcode to Storage (`barcode-scans/{uid}/…`),
 * and this module downloads it, decodes the barcode server-side (ZXing
 * over grayscale pixels produced by sharp), classifies it, and runs the
 * existing book/product metadata lookups — so the client never needs to
 * decode a still photo itself.
 *
 * Dependencies are imported dynamically so importing this module (e.g. in
 * unit tests or environments without the native image stack) never fails
 * at load time; decode attempts degrade to "not found" instead.
 */

import { classifyBarcode, normalizeGtin } from './catalog.js';
import { lookupBookMetadata as performBookLookup } from './book-lookup.js';
import { lookupProductByBarcode as performProductLookup } from './product-lookup.js';

const PRODUCT_FORMATS = ['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128'];

function formatName(zxing, value) {
    for (const [name, v] of Object.entries(zxing.BarcodeFormat)) {
        if (v === value) return name;
    }
    return null;
}

function formatHintFor(format) {
    if (!format) return '';
    return String(format).toLowerCase();
}

/**
 * Decodes a barcode from grayscale luminance pixels.
 * Tries the image as-is and inverted (photos often invert contrast).
 * @param {Uint8Array|Uint8ClampedArray|number[]} luminances row-major, 1 byte/pixel
 * @param {number} width
 * @param {number} height
 * @param {{ formats?: string[] }} [options] BarcodeFormat names to allow
 * @returns {Promise<{ text: string, format: string|null }|null>}
 */
export async function decodeBarcodePixels(luminances, width, height, { formats } = {}) {
    let zxing;
    try {
        zxing = await import('@zxing/library');
    } catch (e) {
        return null;
    }

    const names = (formats && formats.length ? formats : PRODUCT_FORMATS);
    const possible = names.map(n => zxing.BarcodeFormat[n]).filter(v => v !== undefined);
    const hints = new Map();
    hints.set(zxing.DecodeHintType.TRY_HARDER, true);
    if (possible.length) hints.set(zxing.DecodeHintType.POSSIBLE_FORMATS, possible);

    // NOTE: a bare LuminanceSource has no getRow() in @zxing/library, which
    // breaks BinaryBitmap row sampling. RGBLuminanceSource does implement
    // getRow, but in this port it expects 1-byte luminance data (or packed
    // Int32 ARGB) — RGB triplets would be misread. Normalize to grayscale.
    const expectedGrayscale = width * height;
    let gray;
    if (luminances.length === expectedGrayscale) {
        gray = Uint8ClampedArray.from(luminances);
    } else if (luminances.length === expectedGrayscale * 3 || luminances.length === expectedGrayscale * 4) {
        const bpp = luminances.length / expectedGrayscale;
        gray = new Uint8ClampedArray(expectedGrayscale);
        for (let i = 0; i < expectedGrayscale; i++) {
            const o = i * bpp;
            gray[i] = Math.round(luminances[o] * 0.299 + luminances[o + 1] * 0.587 + luminances[o + 2] * 0.114);
        }
    } else {
        return null;
    }
    const base = new zxing.RGBLuminanceSource(gray, width, height);
    const sources = [base];
    try {
        sources.push(base.invert());
    } catch (e) { /* inversion unavailable — as-is attempt still runs */ }

    const reader = new zxing.MultiFormatReader();
    for (const source of sources) {
        try {
            const bitmap = new zxing.BinaryBitmap(new zxing.HybridBinarizer(source));
            const result = reader.decode(bitmap, hints);
            if (result && result.getText()) {
                return { text: result.getText(), format: formatName(zxing, result.getBarcodeFormat()) };
            }
        } catch (e) {
            // Not decodable in this orientation/contrast — try the next.
        }
    }
    return null;
}

/**
 * Decodes a barcode from an encoded image buffer (JPEG/PNG/…), trying
 * EXIF auto-orientation plus 90°/180°/270° rotations, since phone photos
 * of barcodes are routinely sideways.
 * @param {Buffer|Uint8Array} buffer encoded image bytes
 * @param {{ formats?: string[] }} [options]
 * @returns {Promise<{ text: string, format: string|null }|null>}
 */
export async function decodeBarcodeFromBuffer(buffer, { formats } = {}) {
    let sharp;
    try {
        sharp = (await import('sharp')).default;
    } catch (e) {
        return null;
    }

    for (const angle of [0, 90, 180, 270]) {
        try {
            let pipeline = sharp(buffer);
            if (angle === 0) pipeline = pipeline.rotate(); // EXIF auto-orient
            else pipeline = pipeline.rotate(angle);
            const { data, info } = await pipeline
                .resize({ width: 1600, withoutEnlargement: true })
                .raw()
                .toBuffer({ resolveWithObject: true });
            const decoded = await decodeBarcodePixels(data, info.width, info.height, { formats });
            if (decoded) return decoded;
        } catch (e) {
            // Try next rotation.
        }
    }
    return null;
}

/**
 * Downloads an uploaded barcode photo, decodes it server-side, and runs
 * the appropriate metadata lookup.
 * @param {{ imagePath?: string, actorId?: string|null }} params
 * @param {{ db?: Object, bucket?: Object, decodeFromBuffer?: Function,
 *           bookLookup?: Function, productLookup?: Function }} [options]
 * @returns {Promise<Object>} `{ found, kind, barcode, imagePath, book?, candidates?, product?, error? }`
 */
export async function lookupBarcodeFromImage(
    { imagePath, actorId } = {},
    {
        db = null,
        bucket = null,
        decodeFromBuffer = decodeBarcodeFromBuffer,
        bookLookup = performBookLookup,
        productLookup = performProductLookup
    } = {}
) {
    if (!actorId) {
        return { found: false, kind: 'unknown', barcode: null, imagePath: imagePath || null, error: 'Authentication required.' };
    }
    const expectedPrefix = `barcode-scans/${actorId}/`;
    if (!imagePath || typeof imagePath !== 'string' || !imagePath.startsWith(expectedPrefix)) {
        return { found: false, kind: 'unknown', barcode: null, imagePath: imagePath || null, error: 'Invalid image path.' };
    }
    if (!bucket) {
        return { found: false, kind: 'unknown', barcode: null, imagePath, error: 'Image storage unavailable.' };
    }

    let buffer;
    try {
        [buffer] = await bucket.file(imagePath).download();
    } catch (e) {
        return { found: false, kind: 'unknown', barcode: null, imagePath, error: 'Could not download the uploaded photo.' };
    }

    let decoded = null;
    try {
        decoded = await decodeFromBuffer(buffer);
    } catch (e) {
        decoded = null;
    }
    if (!decoded || !decoded.text) {
        return { found: false, kind: 'unknown', barcode: null, imagePath };
    }

    const classified = classifyBarcode(decoded.text, formatHintFor(decoded.format));

    if (classified.kind === 'isbn') {
        const isbn = classified.isbn13 || classified.isbn10;
        let book = null;
        let candidates = [];
        try {
            const res = await bookLookup({ isbn, actorId }, { db });
            if (res && res.found && res.book) book = res.book;
            if (res && Array.isArray(res.candidates)) candidates = res.candidates;
        } catch (e) { /* fall through with routing info only */ }
        return {
            found: !!book,
            kind: 'isbn',
            barcode: isbn,
            isbn13: classified.isbn13 || null,
            isbn10: classified.isbn10 || null,
            book,
            candidates,
            imagePath
        };
    }

    if (classified.kind === 'product') {
        const norm = normalizeGtin(classified.gtin14 || decoded.text);
        let product = null;
        try {
            const res = await productLookup({ gtin: classified.gtin14, actorId }, { db });
            if (res && res.found && res.product) product = res.product;
        } catch (e) { /* fall through with routing info only */ }
        return {
            found: !!product,
            kind: 'product',
            barcode: norm.valid ? norm.gtin : decoded.text,
            gtin14: classified.gtin14,
            product,
            imagePath
        };
    }

    return { found: false, kind: 'unknown', barcode: decoded.text, imagePath };
}
