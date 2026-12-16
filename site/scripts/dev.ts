/*
 * Serves dist/, so what you look at locally is what Netlify publishes. Run `bun run dev`, which builds first.
 *
 * It also answers /demo/* with the recorded streams, the way the service worker does on the published site. That is
 * for plain-http addresses such as a phone on the same network, where the browser will not run a service worker.
 */

import { stat } from "node:fs/promises"
import { join } from "node:path"

const dist = join(import.meta.dir, "..", "dist")
const port = Number(process.env.PORT ?? 4100)
const DROP_WINDOW = 3000
let lastDrop = Number.NEGATIVE_INFINITY

await stat(dist).catch(() => {
  throw new Error("dist/ is missing. Run `bun run build` first.")
})

function demo(path: string): Response {
  return new Response(
    new ReadableStream({
      async start(controller) {
        const { routes } = await Bun.file(join(dist, "data", "streams.json")).json()
        const route = routes[path]
        if (!route) return controller.close()
        const start = performance.now()
        for (const chunk of route.chunks) {
          await Bun.sleep(Math.max(0, chunk.t - (performance.now() - start)))
          controller.enqueue(new TextEncoder().encode(chunk.text))
        }
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  )
}

const server = Bun.serve({
  port,
  hostname: process.env.HOST ?? "localhost",
  idleTimeout: 30,
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname)
    if (path.includes("..")) return new Response("Not found", { status: 404 })
    if (path.startsWith("/demo/")) {
      /* The first metrics request loses its connection, so Datastar retries it. */
      if (path === "/demo/metrics" && performance.now() - lastDrop > DROP_WINDOW) {
        lastDrop = performance.now()
        return new Response(new ReadableStream({ start: (c) => c.error(new Error("dropped")) }))
      }
      return demo(path)
    }
    const file = Bun.file(join(dist, path === "/" ? "index.html" : path))
    return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 })
  },
})

console.log(`http://${server.hostname}:${server.port}`)
