/*
 * The service worker that plays the demo's server. It answers below every fetch wrapper in the page, so the
 * extension's inject.js sees the demo's requests whether it was loaded by this page or by an installed SSE Trace.
 */
importScripts("/js/demo-core.js")

self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== location.origin || !url.pathname.startsWith("/demo/")) return
  event.respondWith(self.demoServer.respond(url, fetch, event.request.signal))
})
