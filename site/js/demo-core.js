/*
 * The demo's server: answers /demo/* with the streams in data/streams.json, recorded from the test app, one chunk at a
 * time on the clock they were recorded with. /demo/metrics drops its first connection, as the test app does, so that
 * Datastar retries it.
 *
 * Shared by the service worker (demo-sw.js), which is the normal case, and by the in-page stand-in in
 * demo-server.js, for browsers where a service worker cannot run.
 */
self.demoServer = (() => {
  const DROP_WINDOW = 3000
  let recording = null
  let lastDrop = -Infinity

  async function respond(url, fetchFn, signal) {
    recording ??= fetchFn("/data/streams.json").then((res) => res.json())
    const route = (await recording).routes[url.pathname]
    if (!route) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } })

    /* A click drops the connection; Datastar's retry, a moment later, gets through. */
    if (url.pathname === "/demo/metrics" && performance.now() - lastDrop > DROP_WINDOW) {
      lastDrop = performance.now()
      return Response.error()
    }

    const encoder = new TextEncoder()
    const timers = []
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of route.chunks) timers.push(setTimeout(() => controller.enqueue(encoder.encode(chunk.text)), chunk.t))
        timers.push(setTimeout(() => controller.close(), (route.chunks.at(-1)?.t ?? 0) + 5))
        signal?.addEventListener("abort", () => {
          timers.forEach(clearTimeout)
          try {
            controller.error(new DOMException("The request was aborted.", "AbortError"))
          } catch {}
        })
      },
      cancel() {
        timers.forEach(clearTimeout)
      },
    })
    return new Response(body, { status: route.status, headers: { "content-type": route.contentType, "cache-control": "no-cache" } })
  }

  return { respond }
})()
