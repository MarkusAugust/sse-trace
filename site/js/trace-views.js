/*
 * The three views below the hero, each a small Rocket component that listens to the stream the hero plays:
 *
 *   <trace-request index="1">  one request opened up: what it sent, what changed, and Datastar's phases
 *   <trace-signals>            the signal tree, live, with the history of changes
 *   <trace-waterfall>          every request on one clock
 *
 * They hold no state of their own beyond what is on screen; the player in stream.js is the only source.
 */

import { rocket } from "/vendor/datastar-rocket.js"
import { bus, fmt, kb, summary } from "./stream.js"

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue
    if (k === "class") node.className = v
    else node.setAttribute(k, v === true ? "" : v)
  }
  node.append(...children.filter((c) => c != null && c !== false))
  return node
}
const listen = (cleanup, fn) => {
  const handler = ({ detail }) => fn(detail)
  bus.addEventListener("trace", handler)
  cleanup(() => bus.removeEventListener("trace", handler))
}
const flat = (obj, prefix = "") =>
  Object.entries(obj ?? {}).flatMap(([k, v]) => (v && typeof v === "object" ? flat(v, `${prefix}${k}.`) : [[`${prefix}${k}`, v]]))

/* ------------------------------------------------------------------------------------------------------------- */

rocket("trace-request", {
  mode: "light",
  props: ({ number }) => ({ index: number.min(0).default(1) }),

  setup: ({ cleanup, host, props }) => {
    const self = { refs: null }
    host.traceRequest = self

    self.draw = (p, i) => {
      const { refs } = self
      if (!refs) return
      const rec = p.replay.requests[i]
      const req = p.requests[i]
      const prev = p.replay.requests[i - 1]
      const query = `?datastar=${encodeURIComponent(JSON.stringify(rec.signals))}`
      const last = req.attempts.at(-1)

      refs.method.textContent = rec.method
      refs.path.textContent = rec.path
      refs.status.textContent = !last ? "pending" : last.error ? "network error" : last.status ?? "open"
      refs.status.dataset.state = !last ? "pending" : last.error ? "error" : last.end != null ? "done" : "open"
      refs.url.textContent = `${rec.path}${rec.method === "GET" ? query : ""}`
      refs.sent.textContent = JSON.stringify(rec.signals, null, 1).replace(/\n\s*/g, " ")
      refs.size.textContent = `↑ ${kb(req.sentBytes)}`

      const before = new Map(flat(prev?.signals))
      const diff = flat(rec.signals).filter(([k, v]) => before.get(k) !== v)
      refs.changed.replaceChildren(
        ...(diff.length
          ? diff.map(([k, v]) => el("tr", {}, el("th", {}, k), el("td", { class: "is-before" }, fmt(before.get(k))), el("td", { class: "tr-diff__arrow" }, "→"), el("td", { class: "is-after" }, fmt(v))))
          : [el("tr", {}, el("td", {}, "Nothing changed."))]),
      )

      /* Datastar's phases as they happened: started for each attempt, then error and retrying, or finished. */
      const phases = []
      req.attempts.forEach((a, n) => {
        phases.push(["started", n])
        if (a.error) phases.push(["error", n], ["retrying", n])
        else if (a.end != null) phases.push(["finished", n])
      })
      const planned = ["started", "error", "retrying", "started", "finished"]
      refs.phases.replaceChildren(
        ...planned.map((name, k) => {
          const done = k < phases.length
          return el("li", { class: `phase phase--${name}${done ? " is-done" : ""}${k === phases.length - 1 ? " is-current" : ""}` }, name)
        }),
      )
      refs.attempts.replaceChildren(
        ...rec.attempts.map((a, n) => {
          const seen = req.attempts[n]
          const text = !seen ? "not yet" : seen.error ? `${seen.error} after ${seen.end - seen.start} ms` : seen.end == null ? `open · ${seen.events} events` : `${seen.status} · ${seen.events} events · ↓${kb(seen.received)} · ${seen.end - seen.start} ms`
          return el("li", { class: seen ? "" : "is-pending" }, el("b", {}, `#${n + 1}`), " ", text)
        }),
      )
    }

    listen(cleanup, (d) => {
      const i = props.index
      if (d.kind === "event" && d.entry.r !== i) return
      self.draw(d.player, i)
    })
  },

  onFirstRender: ({ refs, host }) => {
    host.traceRequest.refs = refs
  },

  render: ({ html }) => html`
      <div class="vd">
        <div class="vd__bar"><span class="vd__label">Request</span><span class="vd__status" data-ref:status data-state="pending">pending</span></div>
        <div class="vd__req"><b data-ref:method>GET</b> <span data-ref:path>/metrics</span></div>
        <dl class="vd__dl">
          <dt>URL</dt><dd><code data-ref:url>/metrics</code></dd>
          <dt>Signals sent <span class="vd__muted" data-ref:size></span></dt><dd><code data-ref:sent>…</code></dd>
          <dt>Changed since previous</dt><dd><table class="tr-diff"><tbody data-ref:changed></tbody></table></dd>
          <dt>Lifecycle</dt><dd><ol class="phases" data-ref:phases></ol></dd>
          <dt>Attempts</dt><dd><ol class="vd__attempts" data-ref:attempts></ol></dd>
        </dl>
      </div>`,
})

/* ------------------------------------------------------------------------------------------------------------- */

rocket("trace-signals", {
  mode: "light",

  setup: ({ cleanup, host }) => {
    const self = { refs: null, rows: new Map(), history: [] }
    host.traceSignals = self

    const drawTree = (signals) => {
      self.rows.clear()
      self.refs.tree.replaceChildren(
        ...flat(signals).map(([path, value]) => {
          const val = el("span", { class: "sig__val" }, fmt(value))
          const row = el("li", { class: "sig" }, el("span", { class: "sig__path" }, path), val)
          self.rows.set(path, row)
          return row
        }),
      )
    }
    const drawHistory = () => {
      self.refs.history.replaceChildren(
        ...self.history.map(([at, path, before, after, source]) =>
          el(
            "li",
            {},
            el("span", { class: "hist__t" }, `${(at / 1000).toFixed(3)}`),
            el("span", { class: "hist__path" }, path),
            el("span", { class: "hist__change" }, el("span", { class: "is-before" }, fmt(before)), " → ", el("span", { class: "is-after" }, fmt(after))),
            el("span", { class: "hist__src" }, source),
          ),
        ),
      )
    }

    listen(cleanup, (d) => {
      if (!self.refs) return
      const p = d.player
      if (d.kind === "reset") {
        self.history = []
        drawTree(p.signals)
        drawHistory()
        return
      }
      if (d.kind !== "event" || !d.entry.changes.length) return
      const req = p.requests[d.entry.r]
      drawTree(p.signals)
      for (const [path, before, after] of d.entry.changes) {
        self.history.unshift([d.entry.at, path, before, after, `${req.method} ${req.path}`])
        const row = self.rows.get(path)
        if (row && !matchMedia("(prefers-reduced-motion: reduce)").matches) row.classList.add("is-changed")
      }
      self.history = self.history.slice(0, 7)
      drawHistory()
    })
  },

  onFirstRender: ({ refs, host }) => {
    host.traceSignals.refs = refs
  },

  render: ({ html }) => html`
      <div class="vd vd--signals">
        <div class="vd__bar"><span class="vd__label">Signals</span><span class="vd__muted">as Datastar holds them</span></div>
        <ul class="sigs" data-ref:tree><li class="sig"><span class="sig__path">deploy.stage</span><span class="sig__val">"idle"</span></li></ul>
        <div class="vd__bar vd__bar--sub"><span class="vd__label">History</span><span class="vd__muted">newest first</span></div>
        <ol class="hist" data-ref:history></ol>
      </div>`,
})

/* ------------------------------------------------------------------------------------------------------------- */

rocket("trace-waterfall", {
  mode: "light",

  setup: ({ cleanup, host }) => {
    const self = { refs: null, player: null, picked: null, pinned: false, raf: 0 }
    host.traceWaterfall = self

    const pct = (ms) => `${Math.min(100, (ms / self.player.duration) * 100).toFixed(2)}%`

    const pick = (entry) => {
      self.picked = entry
      const req = self.player.requests[entry.r]
      self.refs.picked.replaceChildren(
        el("span", { class: "wf__picked-t" }, `${(entry.at / 1000).toFixed(3)} s`),
        el("span", { class: `tr-ev__type tr-ev__type--${entry.type.replace("datastar-patch-", "")}` }, entry.type),
        el("span", {}, entry.warning ? `⚠ ${entry.warning.title}` : summary(entry)),
        el("span", { class: "vd__muted" }, `${req.method} ${req.path} · ${kb(entry.bytes)}`),
      )
    }

    const draw = () => {
      const p = self.player
      const axis = []
      for (let s = 0; s * 1000 <= p.duration; s++) axis.push(el("span", { class: "wf__sec", style: `left:${pct(s * 1000)}` }, `${s}s`))
      self.refs.axis.replaceChildren(...axis)
      self.refs.rows.replaceChildren(
        ...p.replay.requests.map((rec, i) => {
          const req = p.requests[i]
          const lane = el("div", { class: "wf__lane" })
          req.attempts.forEach((a, n) => {
            const end = a.end ?? p.clock
            lane.append(el("span", { class: `wf__bar${a.error ? " is-error" : ""}${a.end == null ? " is-open" : ""}`, style: `left:${pct(a.start)};width:${pct(Math.max(end - a.start, 20))}` }))
            const next = req.attempts[n + 1] ?? (a.error ? { start: rec.attempts[n + 1]?.start } : null)
            if (a.error && next?.start != null && a.end != null) {
              lane.append(el("span", { class: "wf__gap", style: `left:${pct(a.end)};width:${pct(next.start - a.end)}` }, `↻ ${next.start - a.end} ms`))
            }
          })
          for (const e of p.events.filter((x) => x.r === i)) {
            const tick = el("button", { type: "button", class: `wf__tick${e.warning ? " is-warn" : ""}${self.picked === e ? " is-picked" : ""}`, style: `left:${pct(e.at)}`, "aria-label": `${e.type} at ${(e.at / 1000).toFixed(3)} s` })
            tick.addEventListener("click", () => {
              self.pinned = true
              pick(e)
              draw()
            })
            lane.append(tick)
          }
          const last = req.attempts.at(-1)
          return el(
            "div",
            { class: "wf__row" },
            el("span", { class: "wf__name" }, el("b", {}, rec.method), ` ${rec.path}`, el("span", { class: "vd__muted" }, last ? ` ${last.error ? "ERR" : last.status ?? ""}` : "")),
            lane,
          )
        }),
      )
      self.refs.head.style.left = pct(Math.min(p.clock, p.duration))
    }

    listen(cleanup, (d) => {
      if (!self.refs) return
      self.player = d.player
      if (d.kind === "reset") {
        self.picked = null
        self.pinned = false
      }
      if (d.kind === "event" && !self.pinned) pick(d.entry)
      draw()
    })

    const frame = () => {
      const p = self.player
      if (p && self.refs) {
        self.refs.head.style.left = pct(Math.min(p.clock, p.duration))
        if (p.playing && p.requests.some((r) => r.phase === "open")) draw()
      }
      self.raf = requestAnimationFrame(frame)
    }
    self.raf = requestAnimationFrame(frame)
    cleanup(() => cancelAnimationFrame(self.raf))
  },

  onFirstRender: ({ refs, host }) => {
    host.traceWaterfall.refs = refs
  },

  render: ({ html }) => html`
      <div class="vd vd--wf">
        <div class="vd__bar"><span class="vd__label">Timeline</span><span class="vd__muted">shared time axis</span></div>
        <div class="wf">
          <div class="wf__axis" data-ref:axis></div>
          <div class="wf__rows" data-ref:rows></div>
          <div class="wf__overlay" aria-hidden="true"><span class="wf__head" data-ref:head></span></div>
        </div>
        <p class="wf__picked" data-ref:picked><span class="vd__muted">Click a marker to open the event.</span></p>
      </div>`,
})
