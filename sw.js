const CACHE_NAME = "hypertimer-shell-v58";
const APP_SHELL = ["./", "./index.html", "./style.css?v=23", "./script.js?v=59", "./cloud-config.js?v=2", "./cloud.js?v=18", "./wheel/client.mjs?v=37", "./wheel/model.mjs", "./wheel/schedule.mjs", "./wheel/animation.mjs?v=2", "./marble/model.mjs", "./marble/planner.mjs", "./marble/course.mjs", "./marble/course-worker.mjs", "./marble/playback.mjs?v=2", "./marble/manual-editor.mjs"];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key !== CACHE_NAME)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(request)
      .then(response => {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        return request.mode === "navigate" ? (await caches.match("./index.html") || Response.error()) : Response.error();
      })
  );
});
