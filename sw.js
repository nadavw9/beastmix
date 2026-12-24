/* Slot Beasts offline shell (pwa-offline-shell).
 * - install: pre-cache the app shell (the page itself + manifest), then best-effort the bundled Privacy / Terms pages
 *   (ship #4), the offline copy Settings opens instead of the hosted pages when offline; a missing legal page never fails the install.
 * - message "precache": the page hands over the URLs it loaded before this worker controlled it
 *   (entry JS/CSS, fonts, first-paint art) so the first-load set is available offline.
 * - fetch: everything else is cached as it is used. Hashed /assets/ files are immutable: cache-first.
 *   Pages and un-hashed public files are network-first so a deploy is never masked; the cache is the offline fallback.
 * - versioning: `vite build` stamps BUILD (vite.config.ts serviceWorkerBuildIdPlugin), so every deploy ships a new
 *   worker whose activate step deletes the previous build's cache. The page re-posts its first-load set on
 *   controllerchange so the new cache is warm again (src/pwa/register-sw.ts).
 * - never touched: non-GET, cross-origin, outside this worker's scope, Range requests, `cache: no-store`
 *   requests, and responses that are not a plain 200 or say `Cache-Control: no-store` (server/API traffic).
 *   WebSockets never reach a service worker.
 */
const BUILD = "e1fef872bc9b";
const PREFIX = "slot-beasts-";
const CACHE = `${PREFIX}shell-${BUILD}`;
const SHELL = ["./", "./manifest.webmanifest"];
const LEGAL = ["privacy", "privacy-he", "terms", "terms-he"].map((page) => `./legal/${page}.html`).concat("./legal/legal.css");
// dev/preview servers send `Vary: Origin`; module scripts carry Origin and precache fetches do not, so match by URL alone
const MATCH = { ignoreVary: true };

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL).then(() => Promise.all(LEGAL.map((url) =>
        fetch(url).then((response) => store(cache, url, response)).catch(() => undefined)))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(PREFIX) && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function scopeUrl() {
  return new URL(self.registration?.scope ?? "./", self.location.href);
}

function inScope(url) {
  const parsed = new URL(url, self.location.href);
  const scope = scopeUrl();
  return parsed.origin === scope.origin && parsed.pathname.startsWith(scope.pathname);
}

function isHashedAsset(url) {
  return new URL(url, self.location.href).pathname.startsWith(`${scopeUrl().pathname}assets/`);
}

function cacheable(response) {
  return response.status === 200 && !response.type.startsWith("opaque") && !/no-store/i.test(response.headers.get("cache-control") ?? "");
}

async function store(cache, request, response) {
  if (!cacheable(response)) return;
  try {
    await cache.put(request, response);
  } catch {
    // quota or a body the cache refuses: serve the network response anyway
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request, MATCH);
  if (hit) return hit;
  const response = await fetch(request);
  await store(cache, request, response.clone());
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const hit = (await cache.match(request, MATCH)) ?? (await cache.match(request, { ...MATCH, ignoreSearch: true }));
    if (hit) return hit;
    if (request.mode === "navigate") {
      const shell = await cache.match("./", MATCH);
      if (shell) return shell;
    }
    throw error;
  }
  await store(cache, request, response.clone());
  return response;
}

function bypass(request) {
  return request.method !== "GET"
    || !inScope(request.url)
    || new URL(request.url).pathname.endsWith("/sw.js")
    || request.cache === "no-store"
    || Boolean(request.headers?.get?.("range"));
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (bypass(request)) return;
  event.respondWith(isHashedAsset(request.url) && request.mode !== "navigate" ? cacheFirst(request) : networkFirst(request));
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "precache" || !Array.isArray(data.urls)) return;
  const urls = [...new Set(data.urls.filter((url) => typeof url === "string" && inScope(url)))];
  event.waitUntil(caches.open(CACHE).then((cache) => Promise.all(urls.map(async (url) => {
    if (await cache.match(url, MATCH)) return;
    try {
      await store(cache, url, await fetch(url));
    } catch {
      // offline or gone: it is cached on its next use instead
    }
  }))));
});
