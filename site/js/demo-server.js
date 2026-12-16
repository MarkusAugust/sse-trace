/*
 * Starts the demo's server before Datastar and inject.js load. Normally that is the service worker in demo-sw.js.
 *
 * Where a service worker cannot run, such as a plain-http address other than localhost, the same server is put in
 * front of fetch instead. That works when this page loads inject.js itself. With SSE Trace installed in the browser,
 * its inject.js has already wrapped fetch, and a server in front of it would go unseen; then the requests go to the
 * network, where `bun run dev` answers them.
 *
 * window.__demoReady resolves when requests to /demo/* will be answered.
 */
(() => {
  let ready
  window.__demoReady = new Promise((resolve) => (ready = resolve))

  const inPage = () => {
    const realFetch = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href)
      if (url.origin !== location.origin || !url.pathname.startsWith("/demo/")) return realFetch(input, init)
      const res = await self.demoServer.respond(url, realFetch, init?.signal ?? (input instanceof Request ? input.signal : undefined))
      if (res.type === "error") throw new TypeError("Failed to fetch")
      return res
    }
    ready("page")
  }

  if (!("serviceWorker" in navigator) || !window.isSecureContext) {
    if (window.__sseTraceInstalled) return ready("network")
    return inPage()
  }
  const controlled = () => ready("service-worker")
  navigator.serviceWorker
    .register("/demo-sw.js")
    .then(() => {
      if (navigator.serviceWorker.controller) controlled()
      else navigator.serviceWorker.addEventListener("controllerchange", controlled, { once: true })
    })
    .catch(inPage)
})()
