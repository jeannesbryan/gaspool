const CACHE_NAME = "gaspool-pwa-v3";
const NAV_CACHE_NAME = "gaspool-nav-v2";
const OFFLINE_URL = "/offline.html";

const PRECACHE_URLS = [
  OFFLINE_URL,
  "/manifest.json",
  "/assets/android-chrome-512x512.png",
];

const PRIVATE_PREFIXES = [
  "/",
  "/login",
  "/logout",
  "/record",
  "/detail",
  "/video_flex",
  "/heatmap",
  "/calendar",
  "/routes",
  "/segments",
  "/route_plan",
  "/route_import",
  "/gpx_import",
  "/sync_strava",
  "/api",
];

const isPrivateNavigation = (url) => {
  const path = url.pathname;
  if (path === "/offline.html" || path === "/manifest.json") return false;
  if (path.startsWith("/assets/")) return false;
  return PRIVATE_PREFIXES.some(
    (prefix) => path === prefix || (prefix !== "/" && path.startsWith(prefix + "/")) || path === prefix,
  ) || path === "/";
};

self.addEventListener("install", (event) => {
  self.skipWaiting();

  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        PRECACHE_URLS.map((url) =>
          cache.add(new Request(url, { cache: "reload" })),
        ),
      );
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith("gaspool-") &&
                key !== CACHE_NAME &&
                key !== NAV_CACHE_NAME,
            )
            .map((key) => caches.delete(key)),
        ),
      ),
      self.clients.claim(),
    ]),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isNavigation =
    request.mode === "navigate" || request.destination === "document";

  if (!isNavigation) return;

  event.respondWith(
    fetch(request)
      .then(async (response) => {
        if (
          response &&
          response.ok &&
          response.type === "basic" &&
          !isPrivateNavigation(url)
        ) {
          const cache = await caches.open(NAV_CACHE_NAME);
          await cache.put(request, response.clone());
        }

        return response;
      })
      .catch(async () => {
        const cachedPage = await caches.match(request);
        if (cachedPage) return cachedPage;

        const cachedOffline = await caches.match(OFFLINE_URL);
        return (
          cachedOffline ||
          new Response("Gaspool sedang offline. Coba lagi saat koneksi kembali.", {
            status: 503,
            statusText: "Offline",
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          })
        );
      }),
  );
});
