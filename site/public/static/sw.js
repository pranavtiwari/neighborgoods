// Minimal network-first Service Worker for Share, Instead. PWA installability.
// Does not cache HTML/JS aggressively so deployments always take effect immediately.
self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
    // Only intercept same-origin requests. Re-fetching cross-origin
    // subresources (Google Fonts woff2, lh3 avatar images, gstatic scripts)
    // from inside the SW subjects them to connect-src CSP instead of
    // font-src/img-src/script-src, which blocked them and broke icons/avatars.
    // Cross-origin requests are left to the browser's normal load path.
    let url;
    try {
        url = new URL(event.request.url);
    } catch {
        return;
    }
    if (url.origin !== self.location.origin) return;

    // Network-first pass-through for same-origin requests.
    event.respondWith(fetch(event.request));
});
