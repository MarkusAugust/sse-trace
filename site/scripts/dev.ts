/*
 * Serves dist/, so what you look at locally is what Netlify publishes. Run `bun run dev`, which builds first.
 */

import { stat } from "node:fs/promises"
import { join } from "node:path"

const dist = join(import.meta.dir, "..", "dist")
const port = Number(process.env.PORT ?? 4100)

await stat(dist).catch(() => {
  throw new Error("dist/ is missing. Run `bun run build` first.")
})

const server = Bun.serve({
  port,
  hostname: process.env.HOST ?? "localhost",
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname)
    if (path.includes("..")) return new Response("Not found", { status: 404 })
    const file = Bun.file(join(dist, path === "/" ? "index.html" : path))
    return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 })
  },
})

console.log(`http://${server.hostname}:${server.port}`)
