/*
 * The demo's server. Loaded as a plain script before the extension's inject.js and before Datastar, so that both of
 * them call it as if it were the network.
 *
 * Requests to /demo/* are answered with the streams in data/streams.json, recorded from the test app, one chunk at a
 * time on the clock they were recorded with. /demo/metrics drops its first connection, as the test app does, so that
 * Datastar retries it. Everything else goes to the real fetch.
 */
(() => {
  const realFetch = window.fetch.bind(window)
  const recording = realFetch("/data/streams.json").then((res) => res.json())
  const DROP_WINDOW = 3000
  let lastDrop = -Infinity

  window.fetch = async function (input, init) {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith("/demo/")) return realFetch(input, init)

    const route = (await recording).routes[url.pathname]
    if (!route) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } })

    /* A click drops the connection; Datastar's retry, a moment later, gets through. */
    if (url.pathname === "/demo/metrics" && performance.now() - lastDrop > DROP_WINDOW) {
      lastDrop = performance.now()
      throw new TypeError("Failed to fetch")
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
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
})()
