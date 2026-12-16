# The SSE Trace website

The page at [sse-trace.sobernetics.no](https://sse-trace.sobernetics.no/). Static, built with [LO-TEK](https://lo-tek.sobernetics.no/)
and [Datastar Rocket](https://data-star.dev/reference/rocket). It is not part of the extension, and the release zip leaves it out.

```bash
bun install
bun run dev      # builds dist/ and serves it on http://localhost:4100
bun run test     # the page in a headless Chromium; build first
bun run shots    # og.png and demo.png, after the page or the panel changes
bun run record   # data/streams.json, after the demo routes in ../test/app.mjs change
```

## The demo runs the real panel

The build copies the extension's own `panel.html`, `panel.css`, `panel.js`, `features/` and `inject.js` into `dist/ext/`,
so the demo is always the panel as it is in this commit. On the page:

1. A service worker (`demo-sw.js`) answers requests to `/demo/*` with streams recorded from the test app
   (`data/streams.json`), on the clock they were recorded with. The first `/demo/metrics` call drops the connection,
   so Datastar retries. It answers below every fetch wrapper, so an installed SSE Trace sees the demo too.
2. The extension's `inject.js` wraps `fetch`, as in a real page, and posts what it sees. With SSE Trace installed,
   the installed one does this, and the copy on the page steps aside.
3. `js/bridge.js` does what `bridge.js` and `background.js` do in the extension: keeps the messages and feeds them to
   the panel. The panel runs in an iframe in its harness mode (`window.__dsPanelFeed`), and reaches the page through
   `window.__harnessPageEval`, as DevTools' `inspectedWindow.eval` does.
4. `<trace-demo>` (`js/trace-demo.js`, a Rocket component) loads the panel, connects it and runs the deploy once.
   The demo app is outside the component on purpose: Rocket scopes the signals of markup inside a component.

Phones get `demo.png` instead of the live panel.

## Files

| Path | What |
| --- | --- |
| `index.html` | The page. `{{version}}` is filled from `../manifest.json` by the build. |
| `styles/site.css` | Everything that is not LO-TEK. |
| `styles/theme.css` | Generated from `lotek.theme.json` with `bun run theme`. Do not edit by hand. |
| `fonts/` | Chakra Petch and JetBrains Mono, with their OFL licences. |
| `vendor/` | The free Datastar + Rocket bundle. See `vendor/README.md`. |

The build fails when the page uses an `lt-` class that no bundled LO-TEK stylesheet defines. CI also runs
`bunx lotek check index.html` and the browser test.
