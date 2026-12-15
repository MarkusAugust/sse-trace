# Architecture

```
page (MAIN world)  inject.js  --window.postMessage-->  bridge.js  -->  background.js  -->  panel (DevTools)
                   window.__sseTrace  <--chrome.devtools.inspectedWindow.eval--  panel (DSPanel.pageEval / pageCall)
```

- `inject.js` wraps `fetch`, mirrors SSE and exposes `window.__sseTrace` (the page API below).
- `panel.js` is the **core**: state, list, details, cards, events. It exposes `window.DSPanel`.
- Each feature has its own files: `features/<name>.js` and `features/<name>.css`, linked from `panel.html` in a fixed order.

| Feature | What it does |
|---|---|
| `inspect` | Show in Elements, highlight targets on hover |
| `warnings` | Warnings with hints, and the filter in the toolbar |
| `sizes` | Sizes of events, responses and sent signals |
| `record` | Record, pause and limit |
| `signal-diff` | Change tables and the shared signal model `DS.sig` |
| `live-signals` | The Signals view |
| `timeline` | The Timeline card and the waterfall view |
| `lifecycle` | Datastar's phases and chains of retries |
| `cut` | Abort and simulate network error |
| `resend` | Resend, and edit and send |

## Core API: `window.DSPanel` (short: `DS`)

Feature files are IIFEs that run after `panel.js` and before the connection starts, so they see buffered messages too:

```js
(() => {
  const DS = window.DSPanel;
  const { h } = DS;
  DS.hook('eventBadge', (s, e, idx) => h('span', {}, '…'));
})();
```

### Data model

- `s` (request/stream): `{ key, inst, url, method, datastar, headers:[[k,v]], body, bodyKind, time, status, contentType,
  events:[e], text, truncated, closed: {time, reason}|null, meta:{} }`. `meta` is free for features to use, each under
  its own key (e.g. `s.meta.sizes`). `inst` identifies one page load.
- `e` (SSE event): `{ time, event, data:[lines], id, retry, raw, fields:{field:[values]}, meta:{} }`. `fields` holds the
  Datastar fields: for `patch-elements` e.g. `selector`, `mode`, `elements` (one per line), `useViewTransition` and
  `namespace`; for `patch-signals` it holds `signals` (one per line) and `onlyIfMissing`.
- `closed.reason` is one of `completed`, `empty response`, `closed by the client`, `aborted from SSE Trace`,
  `simulated network error` and `page reloaded`, or otherwise an error text (`failed: …`). The code compares these
  strings, so change them everywhere at once.

### Hooks: `DS.hook(name, fn)`

| name | signature | used for |
|---|---|---|
| `beforeIngest` | `(item, {live}) => false?` | drop or hold back messages (pause/record) |
| `item` | `(item, s?, {live})` | after the core has handled a message, unknown types included. `live=false` for buffered messages |
| `clear` | `()` | everything was cleared |
| `trim` | `(removedStreams[])` | the oldest requests were removed |
| `streamBadge` | `(s) => Node` | badge after the path in the list |
| `streamSub` | `(s) => string` | text in the second line of the list |
| `streamFilter` | `(s) => false?` | hide a request in the list |
| `detailActions` | `(s) => Node[]` | buttons in the sticky detail header |
| `requestRows` | `(s) => Node[]` | extra rows at the bottom of Request (use `DS.kv`) |
| `requestActions` | `(s) => Node[]` | buttons in the Request heading |
| `responseRows` | `(s) => Node[]` | extra rows in Response, after the facts line |
| `cards` | `{ order, render(s) => Node }` | custom cards. Request=10, Response=20, Events=30 |
| `eventBadge` | `(s,e,idx) => Node` | badge in the event line, before the preview |
| `eventBody` | `(s,e,idx) => Node[]` | at the top of an opened event |
| `eventActions` | `(s,e,idx) => Node[]` | buttons in an opened event |
| `eventHover` | `(s,e,idx,entering)` | mouse enters or leaves the event line |
| `afterRender` | `()` | after each render |

Hooks may return `null`. An error in a hook is logged and does not stop the panel.

### Helpers and actions

- DOM: `DS.h(tag, props, ...children)`, `DS.kv(label, hint, value)`, `DS.fact(label, value)`,
  `DS.card(id, title, summaryWhenCollapsed, actions, ...content)`, `DS.paramsTable([[k,v]])`,
  `DS.btn(label, onclick, {class,title})`, `DS.copyBtn(label, () => text)`.
- Showing data: `DS.jsonView(obj)`, `DS.htmlView(str)`, `DS.textView(str)`, `DS.smartView(str)`.
- Formatting: `DS.clock(t)`, `DS.ms(n)`, `DS.plural(n, one, many)`, `DS.bytes(str)`, `DS.byteLength(str)`,
  `DS.formatBytes(n)`.
- Parsing: `DS.parseUrl`, `DS.displayPath`, `DS.tryJson(str) => {ok, value|error}`, `DS.sentSignals(s)`,
  `DS.parseEvent(raw)`, `DS.typeClass(name)`, `DS.isErrorClose(s)`, `DS.statusClass(status)`, `DS.curlFor(s)`.
- State: `DS.streams` (Map key→s), `DS.rows`, `DS.selected`, `DS.selectedStream`, `DS.activeView`, `DS.filterQuery()`,
  `DS.isEventOpen(key, idx)`.
- Actions: `DS.render()`, `DS.scheduleRender()` (after an asynchronous update of `meta`), `DS.select(key)`,
  `DS.revealEvent(key, idx)`, `DS.trimTo(max)`, `DS.clearAll()`, `DS.ingest(item)`,
  `DS.toast(text, 'info'|'ok'|'error')`, `DS.addToolbar(...nodes)`,
  `DS.addView({id, label, render(container), onShow, onHide})`, `DS.showView(id)`, `DS.store.get(k, fallback)` and
  `DS.store.set(k, v)` (JSON in localStorage).
- Running in the page: `DS.pageEval(expression) => Promise<value>` and `DS.pageCall(method, ...args) => Promise<value>`
  (calls `window.__sseTrace[method](...args)`). **The result must be synchronous and serialisable as JSON**, because
  `inspectedWindow.eval` does not wait for promises. `inspect(el)` from the DevTools command line is available there.

### APIs the features share

- `DS.warnings = { forEvent(s,e), forStream(s), summary(s) }`: lists of `{level:'error'|'warn', message, hint}`.
- `DS.sizes = { LIMIT, utf8Len, eventBytes, received, sent, isLarge, format }`.
- `DS.inspectTargets(e)`: the targets of a patch-elements event.
- `DS.sig`: the signal model (`applyPatch` with Datastar's mergePatch semantics, `diffStates`, `reconcile`, and a tracker
  per page load).
- `DS.lifecycle = { entries, timelineEntries, chain, retry, gaveUp }`.
- `DS.timeline = { stats, dur, summaryText }`.

### Style

- Use the CSS variables in `panel.css`. Both themes (`:root.dark`) must look right.
- Prefix classes with the feature name (`.tl-…`, `.warn-…`).
- The panel must work at low height (DevTools docked at the bottom, about 420 px) without horizontal scrolling.

## Page API: `window.__sseTrace`

All methods are synchronous and return JSON values. `window.__sseTraceLoaded` is `true` once the script is loaded, and
`version` is a property.

| method | returns and behaviour |
|---|---|
| `find(sel)` | `{found, tag?, id?}`. An invalid selector gives `{found:0, error}`. SSE Trace's own elements are not counted. |
| `highlight(sel\|null)` | `{found}`. Draws an overlay on the matches (max 100) in `<sse-trace-overlay>` and follows scrolling, resizing and morphs. `null` removes it. |
| `abort(key)` | `true` if cut. See below. |
| `fail(key)` | `true` if cut. The stream fails with a `TypeError`, and Datastar retries by its own rules. |
| `live()` | Keys of the open streams that can be cut. |
| `resend(spec)` | `{ok, message}` straight away. The result shows up as ordinary messages. |
| `watchSignals(on)` | `{ok, reason?}`. Sends a snapshot at once, then on every change. Turned off when the last panel for the tab closes. |
| `signals()` | All signals, local `_` signals included, or `null` without Datastar. |
| `status()` | `{version, inst, datastar, via:'module'\|'element'\|null, watching, live, highlight}`, for debugging. |

### Design notes

- **Fetch wrapper.** SSE responses are passed on as a `Response` with a proxy stream. There is one reader on the original,
  and each chunk goes both to the proxy and to the mirror, so there is no `clone()`. Datastar and resend requests get an
  `AbortController` combined with the page's signal. Ordinary Datastar responses are read in full and passed on as a
  copy, so the panel gets the text even when Datastar does not read it (e.g. a 500 response). Other fetch calls are left
  alone.
- **`abort` gives Datastar a clean end of the stream, not an `AbortError`.** Datastar 1.0.5 treats an `AbortError` that
  does not come from its own signal as an error and retries. A clean end gives `finished` without a retry. The network
  request is still aborted. With `retry: 'always'` Datastar retries after a clean end too. If the abort comes before the
  response, Datastar gets an empty 204.
- **Signals.** The state is always built up from `datastar-signal-patch`. The root is read directly when possible, through
  a dynamic `import()` of the same URL the page loaded, which gives the same module instance. If there is no such URL
  (e.g. Datastar in a custom bundle), a hidden `<sse-trace-probe data-init>` is inserted for a moment to get `$` and
  `__action`. Signals are never read in the middle of an effect, and messages are throttled to one per 100 ms.
- **Resend.** `mode:'datastar'` patches `spec.signals` in and sends with Datastar's own action, so the patches are applied
  to the DOM. `mode:'raw'` is a plain `fetch` whose response is read and discarded. Both are marked `origin:'resend'`.

### Messages

- `request`: also has `origin:'resend'` (inherited by retries), and for retries `retryOf:<previous key>` and
  `attempt:<1,2,…>`.
- `lifecycle`: `{type:'lifecycle', time, key?, phase, detail:{el, args?, attempt?}}`. `phase` uses Datastar's own names.
  Order: `request` → `started` → … → `closed` → `finished`. With `fail`: `closed` → `retrying` → a new `request`.
- `signals`: `{type:'signals', time, snapshot, patch?, cause:'watch'|'sse'|'resend'|'page', key?}`. The field is called
  `cause` because `source` is taken by the message envelope (`source:'sse-trace'`).
- `background.js` keeps at most 2000 messages per tab, of which at most 50 are `signals`.

## Known limitations

- Linking `retrying` to the next attempt uses element, method and path. Two simultaneous requests to the same path from
  the same element can be mixed up. Datastar's reopening on `visibilitychange` does not get `retryOf`.
- Ordinary Datastar responses reach Datastar only once the whole response has been read. Datastar waits for the whole text
  anyway.
- Reading the root can in rare cases change signals that Datastar itself would have changed on reading (null inside lists).
- The fallback with `<sse-trace-probe>` needs Datastar to be running and `data-init` not to be blocked.
