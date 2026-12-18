# SSE Trace

DevTools for [Datastar](https://data-star.dev) SSE streams.

Chrome's own EventStream tab can stay empty for streams read with `fetch`, which is how Datastar reads them. SSE Trace
adds a DevTools panel that shows those streams event by event, with the Datastar fields parsed.

Try it in the browser at [sse-trace.sobernetics.no](https://sse-trace.sobernetics.no), where the demo runs the real
panel.

This is an independent project. It is not made or endorsed by the Datastar team, and it is not part of Datastar Pro.

## Install

1. Download the zip from the [latest release](https://github.com/MarkusAugust/sse-trace/releases/latest) and unpack it
   somewhere it can stay. Chrome loads the extension from that folder.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `sse-trace` folder.
4. Reload the page you want to look at and open DevTools. The panel is called **SSE Trace**.

To update, replace the contents of the folder, click the reload icon on the extension and reload the page.

Works in Chrome, Edge, Brave and other Chromium browsers (Chrome 111 or newer). There are no dependencies and no build
step, so you can also clone the repository and load that folder directly.

## Views

The tabs at the top left of the panel:

- **Requests:** a list of requests, with the details of the selected one.
- **Signals:** the page's signals, live, with a history of changes.
- **Timeline:** a waterfall of all requests on a shared time axis.

## Requests

- **The list** shows method, path, status, duration, number of events and size (↓ received, ↑ sent). A green dot means
  the stream is open. Badges: ⚠ warnings, ↻ retry or resent, ✕ gave up.
- **Warnings** for mistakes that Datastar ignores or only logs, each with a hint on how to fix it:
  - invalid JSON in signals
  - unknown mode
  - a patch without an id and without a selector
  - targets that do not exist in the page
  - event names from before Datastar 1.0
  - HTTP errors and unexpected content types
  - signals that are too large
- **Request:** URL, query parameters, signals or body, headers, and the size of the signals sent.
  - **Changed since previous** shows what differs in the signals from the previous call.
  - **Resend** repeats the request in one of three ways: via Datastar with the original signals, via Datastar with the
    page's current signals, or as a raw fetch that leaves the page unchanged.
  - **Edit and send…** lets you change the method, URL and signals, with live JSON validation.
  - **Copy URL** and **Copy as curl**.
- **Response:** status, content type, state, amount received, and Datastar's own lifecycle phases (started, finished,
  error, retrying, retries-failed) with the chain of attempts.
- **Timeline:** one marker per event, plus pauses, phases and retries. Click a marker to open the event.
- **Events:**
  - `patch-elements`: the target as a chip, highlighted HTML, **Show in Elements**, and the target highlighted on the
    page while you hover.
  - `patch-signals`: a change table (before → after) and **Show in Signals**.
  - Size, copy and raw data.
- **Open streams:** **Abort** (Datastar does not retry) and **Simulate network error** (Datastar retries by its own
  retry rules).

## Toolbar

- **Record** (red dot): when off, new requests are ignored. Streams already in the list still complete.
- **Pause:** freezes the view. Messages are queued, and **Resume** applies them without loss.
- **Max:** how many requests to keep (50, 200, 1000 or unlimited).
- **Warnings only**, **Preserve log**, **Datastar only**, **Follow latest** and a filter field.

Sections collapse when you click their heading, and the choice is remembered. Light and dark follow DevTools.

## How it works

- `inject.js` runs in the page's own JS world before the page's scripts. It wraps `window.fetch`, gives Datastar a stream
  it controls (so a stream can be cut), and mirrors everything to the panel. It exposes `window.__sseTrace`.
- `bridge.js` → `background.js` → the panel. The background keeps a buffer per tab, so you also see what happened before
  you opened DevTools.
- The panel is a core (`panel.js`) plus one file per feature under `features/`. [ARCHITECTURE.md](ARCHITECTURE.md)
  describes the API between them.

## Good to know

- The extension wraps `fetch` on every page, but only changes how Datastar requests and SSE responses are handled. The
  traffic it records never leaves the browser. To limit it, change `matches` in `manifest.json`, for example to
  `http://localhost/*`.
- Sizes are uncompressed. Response bodies over 200,000 characters are truncated. CRLF line endings are normalised, so
  sizes are slightly low for CRLF streams.
- It relies on how Datastar 1.0.5 behaves. A later Datastar version can change details such as the retry rules.

## Releasing

1. Set `version` in `manifest.json` and push to `master`.
2. Publish a release on GitHub with a new, matching tag, e.g. `v0.3.1`.

The release workflow then runs the tests, builds the zip and attaches it to the release. Pushing the tag yourself works too.

## Contributing

Issues are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request.

## Licence

[MIT](LICENSE) © August Søberg-Klyver
