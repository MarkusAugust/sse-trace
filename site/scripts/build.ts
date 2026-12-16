/*
 * Assembles dist/ out of the sources, the same way the Sobernetics landing page does: no bundler, a copy step and
 * one concatenated LO-TEK stylesheet. The tokens come first, then our generated theme, then only the components the
 * page uses, so the order is guaranteed by the build rather than by whoever edits the <head> next.
 *
 * The version on the page is read from the extension's manifest.json, so the site never claims a version that does
 * not exist.
 */

import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const root = dirname(import.meta.dir)
const dist = join(root, "dist")
const lotek = join(root, "node_modules", "@lo-tek", "interfaces", "src")

/** The components the page actually uses. Add to this when the markup starts using another. */
const components = ["skip-link", "link", "button", "badge", "progress", "accordion"]

const read = (path: string) => readFile(path, "utf8")

const css = [
  await read(join(lotek, "tokens", "tokens.css")),
  await read(join(root, "styles", "theme.css")),
  ...(await Promise.all(components.map((c) => read(join(lotek, "components", "css", c, `${c}.css`))))),
].join("\n")

/*
 * Every `lt-` class the page writes has to come from a stylesheet the page ships. The list above is kept by hand, so
 * forgetting one is silent: the class does nothing. A missing component fails the build instead. The demo's server
 * markup lives in test/app.mjs and the scripts, so those are checked too.
 */
const sources = [
  await read(join(root, "index.html")),
  await read(join(root, "..", "test", "app.mjs")),
  ...(await Promise.all((await readdir(join(root, "js"))).map((f) => read(join(root, "js", f))))),
]
const used = new Set<string>()
for (const text of sources) for (const [, name] of text.matchAll(/class="[^"]*?\b(lt-[a-z-]+(?:__[a-z-]+)?)/g)) used.add(name)
const missing = [...used].filter((name) => !css.includes(`.${name}`))
if (missing.length) {
  throw new Error(`The page uses ${missing.join(", ")}, which no bundled stylesheet defines. Add the component to \`components\` in scripts/build.ts.`)
}

const { version } = JSON.parse(await read(join(root, "..", "manifest.json")))
/* The Søbernetics mark, inline so it can take the theme's colours, as on the other Søbernetics sites. */
const sobernetics = (await read(join(root, "assets", "sobernetics.svg"))).trim()
const html = (await read(join(root, "index.html"))).replaceAll("{{version}}", version).replaceAll("{{sobernetics}}", sobernetics)
if (html.includes("{{")) throw new Error("index.html has a placeholder the build does not fill.")

await rm(dist, { recursive: true, force: true })
await mkdir(join(dist, "vendor"), { recursive: true })
await writeFile(join(dist, "index.html"), html)
await writeFile(join(dist, "lotek.css"), css)
await cp(join(root, "styles", "site.css"), join(dist, "site.css"))
await cp(join(root, "favicon.svg"), join(dist, "favicon.svg"))
await cp(join(root, "demo-sw.js"), join(dist, "demo-sw.js"))
await cp(join(root, "js"), join(dist, "js"), { recursive: true })
await cp(join(root, "data"), join(dist, "data"), { recursive: true })
await cp(join(root, "fonts"), join(dist, "fonts"), { recursive: true })
await cp(join(root, "vendor", "datastar-rocket.js"), join(dist, "vendor", "datastar-rocket.js"))
/* The extension's own panel and inject.js, as they are in the repository. The demo runs the real thing. */
await mkdir(join(dist, "ext"), { recursive: true })
for (const file of ["panel.html", "panel.css", "panel.js", "inject.js"]) await cp(join(root, "..", file), join(dist, "ext", file))
await cp(join(root, "..", "features"), join(dist, "ext", "features"), { recursive: true })

for (const picture of ["og.png", "demo.png"]) {
  await cp(join(root, picture), join(dist, picture)).catch(() => console.warn(`${picture} is missing. Run \`bun run shots\`.`))
}

console.log(`Wrote dist/ for v${version}`)
