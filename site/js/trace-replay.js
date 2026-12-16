/*
 * <trace-replay>: the panel in the hero. Plays data/replay.json back into the demo app and shows it the way the
 * SSE Trace panel does: the requests, the events of the selected one, the event in focus and a timeline.
 *
 * Rocket carries the shell and the readouts that are state shown as text. The rows are written by hand, because they
 * are appended one at a time as the stream arrives, and rebuilding the list for each event would throw away the hover.
 */

import { rocket } from "/vendor/datastar-rocket.js"
import { Player, bus, fmt, kb, summary, targetOf } from "./stream.js"

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)")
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
const short = (type) => type.replace("datastar-patch-", "")
const secs = (ms) => (ms / 1000).toFixed(3)

/* HTML, lightly coloured: tags, attribute names and values. Escaped first, so nothing in a patch is ever run. */
function highlight(html) {
  const esc = html.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  return esc.replace(/&lt;(\/?)([a-z0-9-]+)(.*?)(\/?)&gt;/gi, (_, slash, tag, attrs, self) => {
    const a = attrs.replace(/([a-z-:]+)=("[^"]*")/gi, '<span class="hl-attr">$1</span>=<span class="hl-val">$2</span>')
    return `<span class="hl-tag">&lt;${slash}${tag}</span>${a}<span class="hl-tag">${self}&gt;</span>`
  })
}

/* The outline over an event's target in the demo app, as the panel draws it over the page. */
const overlay = el("div", { class: "target-outline", "aria-hidden": "true" }, el("span"))
function outline(target, label) {
  if (!target) return overlay.remove()
  const r = target.getBoundingClientRect()
  Object.assign(overlay.style, { top: `${r.top + scrollY}px`, left: `${r.left + scrollX}px`, width: `${r.width}px`, height: `${r.height}px` })
  overlay.firstChild.textContent = label
  if (!overlay.isConnected) document.body.append(overlay)
}

/* The flash on whatever an event just patched: the one place the foil comes out. */
function flash(target) {
  if (!target || reduceMotion.matches) return
  target.classList.remove("is-patched")
  void target.offsetWidth
  target.classList.add("is-patched")
}

const IDLE_STATUS = '<span id="status" class="lt-badge" data-color="neutral">idle</span>'
const IDLE_METRICS = '<dl id="metrics" class="demo__metrics"><dt>p50</dt><dd>—</dd><dt>rps</dt><dd>—</dd><dt>errors</dt><dd>—</dd></dl>'

rocket("trace-replay", {
  mode: "light",

  props: ({ string, number }) => ({
    src: string.default("/data/replay.json"),
    /* How many events the still frame shows when motion is reduced. */
    still: number.min(0).default(14),
  }),

  setup: ({ $$, action, cleanup, host }) => {
    $$.ready = false
    $$.playing = false
    $$.reqs = 0
    $$.evs = 0
    $$.down = "0 B"
    $$.warns = 0
    const self = { player: null, refs: null, selected: 0, follow: true, focus: null, hover: null, raf: 0 }
    host.traceReplay = self

    action("toggle", () => self.player?.toggle())
    action("step", () => self.player?.step())
    action("restart", () => {
      self.follow = true
      self.player?.restart()
      if (!self.player?.playing) self.player?.step()
    })

    const sync = (p) => {
      $$.playing = p.playing
      $$.reqs = p.requests.filter((r) => r.attempts.length).length
      $$.evs = p.events.length
      $$.down = kb(p.requests.flatMap((r) => r.attempts).reduce((n, a) => n + (a?.received ?? 0), 0))
      $$.warns = p.warnings.length
    }

    const onTrace = ({ detail }) => {
      if (!self.refs) return
      const { kind, player } = detail
      if (kind === "open" && self.follow) self.selected = detail.r
      if (kind === "reset") {
        self.focus = null
        self.refs.events.replaceChildren()
      }
      if (kind === "event") {
        const { entry } = detail
        if (entry.r === self.selected) self.refs.events.prepend(row(entry, true))
        if (!self.hover) self.focus = entry
        flash(targetOf(entry))
      }
      if (["open", "fail", "close", "reset", "event"].includes(kind)) drawRequests(player)
      if (kind === "event" || kind === "reset" || kind === "state") drawDetail()
      if (kind === "state" || kind === "reset") drawEvents(player)
      drawTimeline(player)
      sync(player)
    }
    bus.addEventListener("trace", onTrace)
    cleanup(() => bus.removeEventListener("trace", onTrace))

    /* A hidden tab plays nothing, and picks up where it was when it comes back. */
    let hiddenWhilePlaying = false
    const onVisibility = () => {
      const p = self.player
      if (!p) return
      if (document.hidden && p.playing) {
        hiddenWhilePlaying = true
        p.pause()
      } else if (!document.hidden && hiddenWhilePlaying) {
        hiddenWhilePlaying = false
        p.play()
      }
    }
    document.addEventListener("visibilitychange", onVisibility)
    cleanup(() => document.removeEventListener("visibilitychange", onVisibility))

    function row(entry, fresh = false) {
      const li = el(
        "li",
        { class: `tr-ev${fresh ? " is-new" : ""}${entry.warning ? " is-warn" : ""}`, "data-n": entry.n, tabindex: "0" },
        el("span", { class: "tr-ev__t" }, `+${entry.t}`),
        el("span", { class: `tr-ev__type tr-ev__type--${short(entry.type)}` }, short(entry.type)),
        el("span", { class: "tr-ev__sum" }, entry.warning ? `⚠ ${summary(entry)}` : summary(entry)),
        el("span", { class: "tr-ev__size" }, kb(entry.bytes)),
      )
      const enter = () => {
        self.hover = entry
        self.focus = entry
        drawDetail()
        const target = targetOf(entry)
        outline(target, entry.args.selector || (target ? `#${target.id}` : ""))
      }
      const leave = () => {
        self.hover = null
        outline(null)
      }
      li.addEventListener("pointerenter", enter)
      li.addEventListener("focus", enter)
      li.addEventListener("pointerleave", leave)
      li.addEventListener("blur", leave)
      /* No hover on a phone: a tap marks the target until the next tap. */
      li.addEventListener("click", () => (self.hover === entry && overlay.isConnected ? leave() : enter()))
      return li
    }

    function drawEvents(p) {
      const list = p.events.filter((e) => e.r === self.selected).reverse()
      self.refs.events.replaceChildren(...list.map((e) => row(e)))
    }

    function drawRequests(p) {
      self.refs.reqs.replaceChildren(
        ...p.requests.map((req, i) => {
          if (!req.attempts.length) return ""
          const last = req.attempts.at(-1)
          const events = req.attempts.reduce((n, a) => n + a.events, 0)
          const received = req.attempts.reduce((n, a) => n + a.received, 0)
          const warned = p.warnings.some((w) => w.r === i)
          const retried = req.attempts.length > 1 || req.phase === "retrying"
          const status = last.error ? "ERR" : last.status ?? "…"
          const dur = last.end != null ? `${last.end - req.attempts[0].start} ms` : "open"
          const b = el(
            "button",
            { type: "button", class: `tr-req${i === self.selected ? " is-selected" : ""}`, "aria-pressed": String(i === self.selected) },
            el("span", { class: `tr-req__live${req.phase === "open" ? " is-open" : ""}`, "aria-hidden": "true" }),
            el("span", { class: "tr-req__method" }, req.method),
            el("span", { class: "tr-req__path" }, req.path),
            el("span", { class: "tr-req__badges" }, warned ? el("span", { class: "tr-badge tr-badge--warn", title: "Warnings" }, "⚠") : "", retried ? el("span", { class: "tr-badge", title: "Retried" }, "↻") : ""),
            el("span", { class: `tr-req__status${last.error ? " is-error" : ""}` }, String(status)),
            el("span", { class: "tr-req__meta" }, `${events} ev · ↓${kb(received)} ↑${kb(req.sentBytes)} · ${dur}`),
          )
          b.addEventListener("click", () => {
            self.selected = i
            self.follow = false
            drawRequests(p)
            drawEvents(p)
          })
          return b
        }),
      )
    }

    function drawDetail() {
      const d = self.refs.detail
      const e = self.focus
      if (!e) {
        d.replaceChildren(el("p", { class: "tr-detail__empty" }, "Waiting for the first event…"))
        return
      }
      const head = el(
        "div",
        { class: "tr-detail__head" },
        el("span", { class: `tr-ev__type tr-ev__type--${short(e.type)}` }, e.type),
        el("span", { class: "tr-chip" }, summary(e)),
        el("span", { class: "tr-detail__at" }, `${secs(e.at)} s · ${kb(e.bytes)}`),
      )
      let body
      if (e.warning) {
        body = el("div", { class: "tr-detail__warn" }, el("b", {}, `⚠ ${e.warning.title}`), el("span", {}, e.warning.hint))
      } else if (e.type === "datastar-patch-signals") {
        body = el(
          "table",
          { class: "tr-diff" },
          el("tbody", {}, ...e.changes.map(([path, before, after]) => el("tr", {}, el("th", {}, path), el("td", { class: "is-before" }, fmt(before)), el("td", { class: "tr-diff__arrow" }, "→"), el("td", { class: "is-after" }, fmt(after))))),
        )
      } else {
        body = el("pre", { class: "tr-html" })
        body.innerHTML = highlight(e.args.elements ?? "")
      }
      d.replaceChildren(head, body)
    }

    function drawTimeline(p) {
      const t = self.refs.timeline
      const total = p.duration
      const pct = (ms) => `${Math.min(100, (ms / total) * 100).toFixed(2)}%`
      const lanes = p.requests.map((req, i) =>
        el(
          "div",
          { class: "tr-lane" },
          ...req.attempts.map((a) => {
            const end = a.end ?? p.clock
            const bar = el("span", { class: `tr-bar${a.error ? " is-error" : ""}${a.end == null ? " is-open" : ""}` })
            bar.style.left = pct(a.start)
            bar.style.width = pct(Math.max(end - a.start, total / 200))
            return bar
          }),
          ...p.events
            .filter((e) => e.r === i)
            .map((e) => {
              const tick = el("span", { class: `tr-tick${e.warning ? " is-warn" : ""}` })
              tick.style.left = pct(e.at)
              return tick
            }),
        ),
      )
      t.replaceChildren(...lanes, self.playhead)
    }

    const frame = () => {
      const p = self.player
      if (p && self.refs) {
        self.refs.clock.textContent = secs(Math.min(p.clock, p.duration))
        self.playhead.style.left = `${Math.min(100, (p.clock / p.duration) * 100)}%`
        const open = p.requests.some((r) => r.phase === "open")
        if (open && p.playing) drawTimeline(p)
      }
      self.raf = requestAnimationFrame(frame)
    }
    cleanup(() => cancelAnimationFrame(self.raf))

    self.start = async (props, refs) => {
      self.refs = refs
      const res = await fetch(props.src)
      const replay = await res.json()
      self.player = new Player(replay, {
        initialSignals: replay.requests[0].signals,
        resetApp: () => {
          document.getElementById("status")?.insertAdjacentHTML("afterend", IDLE_STATUS)
          document.getElementById("status")?.remove()
          document.getElementById("log")?.replaceChildren()
          document.getElementById("toasts")?.replaceChildren()
          const m = document.getElementById("metrics")
          if (m) m.outerHTML = IDLE_METRICS
          document.dispatchEvent(
            new CustomEvent("datastar-fetch", {
              detail: { type: "datastar-patch-signals", el: document.documentElement, argsRaw: { signals: JSON.stringify(replay.requests[0].signals) } },
            }),
          )
        },
      })
      $$.ready = true
      drawRequests(self.player)
      drawDetail()
      drawTimeline(self.player)
      sync(self.player)
      self.raf = requestAnimationFrame(frame)
      if (reduceMotion.matches) {
        self.player.seek(props.still)
      } else {
        /* Let the boot sequence finish before the stream starts. */
        setTimeout(() => self.player.play(), 1100)
      }
    }
  },

  onFirstRender: ({ refs, host, props }) => {
    const self = host.traceReplay
    self.playhead = document.createElement("span")
    self.playhead.className = "tr-playhead"
    self.start(props, refs).catch((err) => {
      refs.detail.textContent = `Could not load the recording: ${err.message}`
    })
  },

  render: ({ html }) => html`
    <div class="tr" data-attr:data-playing="$$playing">
      <div class="tr-bar-top">
        <span class="tr-brand"><span class="brand__mark" aria-hidden="true"></span>SSE Trace</span>
        <span class="tr-tabs" aria-hidden="true"><span class="is-current">Requests</span><span>Signals</span><span>Timeline</span></span>
        <span class="tr-live"><i aria-hidden="true"></i><span data-text="$$playing ? 'LIVE' : 'PAUSED'">LIVE</span></span>
        <span class="tr-clock"><span data-ref:clock>0.000</span> s</span>
        <span class="tr-controls">
          <button type="button" class="tr-btn" data-on:click="@toggle()" data-text="$$playing ? 'Pause' : 'Play'" data-attr:disabled="!$$ready">Pause</button>
          <button type="button" class="tr-btn" data-on:click="@step()" data-show="!$$playing" data-attr:disabled="!$$ready">Step</button>
          <button type="button" class="tr-btn" data-on:click="@restart()" data-attr:disabled="!$$ready">Replay</button>
        </span>
      </div>
      <div class="tr-body">
        <div class="tr-reqs" data-ref:reqs aria-label="Requests"></div>
        <div class="tr-events">
          <div class="tr-events__head" aria-hidden="true"><span>ms</span><span>event</span><span>target</span><span>size</span></div>
          <ol class="tr-events__list" data-ref:events aria-label="Events of the selected request"></ol>
        </div>
      </div>
      <div class="tr-detail" data-ref:detail aria-live="off"></div>
      <div class="tr-timeline" aria-hidden="true"><div class="tr-timeline__in" data-ref:timeline></div></div>
      <div class="tr-foot">
        <span><b data-text="$$reqs">0</b> requests</span>
        <span><b data-text="$$evs">0</b> events</span>
        <span>↓ <b data-text="$$down">0 B</b></span>
        <span class="tr-foot__warn" data-class:is-on="$$warns > 0">⚠ <b data-text="$$warns">0</b> warnings</span>
      </div>
    </div>
  `,
})
