# The SSE Trace website

The page at [sse-trace.sobernetics.no](https://sse-trace.sobernetics.no/). Static, built with [LO-TEK](https://lo-tek.sobernetics.no/)
and [Datastar Rocket](https://data-star.dev/reference/rocket). It is not part of the extension, and the release zip leaves it out.

```bash
bun install
bun run dev      # builds dist/ and serves it on http://localhost:4100
bun run test     # the page in a headless Chromium; build first
```

## How the demo works

The hero plays back a real stream. `scripts/record.mjs` starts the test app (`../test/app.mjs`), sends the requests
Datastar would send, and writes every SSE event with its arrival time to `data/replay.json`. Run it again with
`bun run record` when the demo routes in the test app change.

On the page, `js/stream.js` plays the recording on its own clock and hands each event to Datastar as a `datastar-fetch`
event, the way Datastar's own fetch does. Datastar then patches the demo app itself. An event the panel would warn
about is not handed over, only flagged. The three views further down (`js/trace-views.js`) listen to the same player.

## Files

| Path | What |
| --- | --- |
| `index.html` | The page. `{{version}}` is filled from `../manifest.json` by the build. |
| `styles/site.css` | Everything that is not LO-TEK: the HUD, the neon and the foil. |
| `styles/theme.css` | Generated from `lotek.theme.json` with `bun run theme`. Do not edit by hand. |
| `js/` | The Rocket components and the player. |
| `data/replay.json` | The recording. |
| `fonts/` | Chakra Petch and JetBrains Mono, with their OFL licences. |
| `vendor/` | The free Datastar + Rocket bundle. See `vendor/README.md`. |
| `og.png` | The share card, a screenshot of the page. `bun run og` makes it again. |

The build (`scripts/build.ts`) fails when the page uses an `lt-` class that no bundled LO-TEK stylesheet defines.
CI also runs `bunx lotek check index.html` and the browser test.
