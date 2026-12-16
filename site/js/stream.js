/*
 * The recorded stream, played back in real time.
 *
 * data/replay.json holds what the test app sent (scripts/record.mjs). The player walks through it on the clock it
 * was recorded with and hands every event to Datastar the way Datastar's own fetch does: as a `datastar-fetch` event
 * on the document. Datastar then patches the demo app itself. Events that Datastar would reject are not handed over,
 * only flagged, the way the panel flags them.
 *
 * Everything on the page that shows the stream listens to `bus`, so one recording drives the hero, the signals, the
 * waterfall and the warnings at once.
 */

export const bus = new EventTarget()

const MODES = ["outer", "inner", "remove", "replace", "prepend", "append", "before", "after"]
const OLD_NAMES = {
  "datastar-merge-fragments": "datastar-patch-elements",
  "datastar-merge-signals": "datastar-patch-signals",
  "datastar-remove-fragments": "datastar-patch-elements",
  "datastar-remove-signals": "datastar-patch-signals",
}
const HOLD = 3200

/** Datastar's reading of `data:` lines: the first word is the key, repeated keys are joined with newlines. */
export function args(ev) {
  const out = {}
  for (const line of ev.data) {
    const i = line.indexOf(" ")
    const key = i < 0 ? line : line.slice(0, i)
    const value = i < 0 ? "" : line.slice(i + 1)
    out[key] = key in out ? `${out[key]}\n${value}` : value
  }
  return out
}

/** The ids of the top-level elements in a patch, or null for one that has no id. */
const topIds = (html) => {
  const t = document.createElement("template")
  t.innerHTML = html
  return [...t.content.children].map((el) => el.id || null)
}

/** What the panel would warn about, or null. Only the checks the recording can trigger, written the same way. */
export function inspect(ev, a) {
  if (OLD_NAMES[ev.type]) {
    return { title: `${ev.type} is from before Datastar 1.0`, hint: `Datastar ignores it. Send ${OLD_NAMES[ev.type]}.` }
  }
  if (ev.type === "datastar-patch-elements") {
    const mode = a.mode || "outer"
    if (!MODES.includes(mode)) return { title: `Unknown mode “${mode}”`, hint: `Datastar rejects it. Use one of ${MODES.join(", ")}.` }
    if (a.selector) {
      if (!document.querySelector(a.selector)) {
        return { title: `No element matches ${a.selector}`, hint: "Datastar logs an error and skips the patch. Check the selector, or patch the target in first." }
      }
    } else if (mode !== "remove") {
      const ids = topIds(a.elements ?? "")
      if (ids.some((id) => !id)) return { title: "Patch without an id or a selector", hint: "Give the top-level element an id, or send a selector." }
      const gone = ids.find((id) => !document.getElementById(id))
      if (gone) return { title: `No element matches #${gone}`, hint: "Datastar logs an error and skips the patch." }
    }
  }
  if (ev.type === "datastar-patch-signals") {
    try {
      JSON.parse(a.signals)
    } catch {
      return { title: "Invalid JSON in signals", hint: "Datastar cannot parse it, and no signal changes." }
    }
  }
  return null
}

/** Merges a JSON merge patch into `model` and lists what changed, as [path, before, after]. */
export function mergeSignals(model, patch, path = []) {
  const changes = []
  for (const [key, value] of Object.entries(patch)) {
    const p = [...path, key]
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!model[key] || typeof model[key] !== "object") model[key] = {}
      changes.push(...mergeSignals(model[key], value, p))
    } else if (value === null) {
      if (key in model) changes.push([p.join("."), model[key], undefined])
      delete model[key]
    } else if (model[key] !== value) {
      changes.push([p.join("."), model[key], value])
      model[key] = value
    }
  }
  return changes
}

const clone = (v) => JSON.parse(JSON.stringify(v))

/*
 * The steps, in time order. An attempt opens, its events arrive, it closes or fails, and a failed one is followed by
 * the next attempt after Datastar's retry interval: the recording already has that gap in it.
 */
function timeline(replay) {
  const steps = []
  replay.requests.forEach((req, r) => {
    req.attempts.forEach((at, a) => {
      steps.push({ at: at.start, kind: "open", r, a })
      for (const ev of at.events) steps.push({ at: at.start + ev.t, kind: "event", r, a, ev })
      steps.push({ at: at.end, kind: at.error ? "fail" : "close", r, a })
    })
  })
  return steps.sort((x, y) => x.at - y.at)
}

export class Player {
  constructor(replay, { initialSignals, resetApp }) {
    this.replay = replay
    this.steps = timeline(replay)
    this.duration = replay.duration
    this.initialSignals = initialSignals
    this.resetApp = resetApp
    this.playing = false
    this.timer = 0
    this.reset()
  }

  reset() {
    clearTimeout(this.timer)
    this.i = 0
    this.offset = 0
    this.startedAt = performance.now()
    this.signals = clone(this.initialSignals)
    this.requests = this.replay.requests.map((req) => ({
      method: req.method,
      path: req.path,
      sent: req.signals,
      sentBytes: new TextEncoder().encode(JSON.stringify(req.signals)).length,
      attempts: [],
      phase: "pending",
    }))
    this.events = []
    this.warnings = []
    this.resetApp?.()
    this.emit({ kind: "reset" })
  }

  /** Milliseconds into the recording. */
  get clock() {
    return this.playing ? this.offset + (performance.now() - this.startedAt) : this.offset
  }

  emit(detail) {
    bus.dispatchEvent(new CustomEvent("trace", { detail: { ...detail, player: this } }))
  }

  play() {
    if (this.playing) return
    if (this.i >= this.steps.length) this.reset()
    this.playing = true
    this.startedAt = performance.now()
    this.emit({ kind: "state" })
    this.schedule()
  }

  pause() {
    if (!this.playing) return
    this.offset = this.clock
    this.playing = false
    clearTimeout(this.timer)
    this.emit({ kind: "state" })
  }

  toggle() {
    this.playing ? this.pause() : this.play()
  }

  schedule() {
    clearTimeout(this.timer)
    if (!this.playing) return
    const next = this.steps[this.i]
    if (!next) {
      this.timer = setTimeout(() => this.restart(), HOLD)
      return
    }
    this.timer = setTimeout(() => {
      this.run(this.steps[this.i++])
      this.schedule()
    }, Math.max(0, next.at - this.clock))
  }

  restart() {
    const was = this.playing
    this.playing = false
    this.reset()
    if (was) this.play()
  }

  /** Runs steps up to and including the next event, without waiting. For stepping by hand. */
  step() {
    if (this.i >= this.steps.length) this.reset()
    while (this.i < this.steps.length) {
      const s = this.steps[this.i++]
      this.offset = s.at
      this.run(s)
      if (s.kind === "event") break
    }
    this.emit({ kind: "state" })
  }

  /** Jumps straight to the state after `count` events, for the still frame. */
  seek(count) {
    this.pause()
    this.reset()
    while (this.i < this.steps.length && this.events.length < count) {
      const s = this.steps[this.i++]
      this.offset = s.at
      this.run(s)
    }
    this.emit({ kind: "state" })
  }

  run(s) {
    const req = this.requests[s.r]
    const rec = this.replay.requests[s.r].attempts[s.a]
    if (s.kind === "open") {
      req.attempts[s.a] = { start: rec.start, end: null, status: null, error: null, received: 0, events: 0 }
      req.phase = "open"
      this.emit({ kind: "open", r: s.r, a: s.a })
      return
    }
    const at = req.attempts[s.a]
    if (s.kind === "fail") {
      at.end = rec.end
      at.error = rec.error
      req.phase = s.a + 1 < this.replay.requests[s.r].attempts.length ? "retrying" : "failed"
      this.emit({ kind: "fail", r: s.r, a: s.a })
      return
    }
    if (s.kind === "close") {
      at.end = rec.end
      at.status = rec.status
      req.phase = "done"
      this.emit({ kind: "close", r: s.r, a: s.a })
      return
    }

    at.status = rec.status
    at.received += s.ev.bytes
    at.events++
    const a = args(s.ev)
    const warning = inspect(s.ev, a)
    let changes = []
    if (!warning && s.ev.type === "datastar-patch-signals") changes = mergeSignals(this.signals, JSON.parse(a.signals))
    const entry = { n: this.events.length, at: s.at, t: s.ev.t, r: s.r, a: s.a, type: s.ev.type, bytes: s.ev.bytes, args: a, warning, changes }
    this.events.push(entry)
    if (warning) this.warnings.push(entry)
    else document.dispatchEvent(new CustomEvent("datastar-fetch", { detail: { type: s.ev.type, el: document.documentElement, argsRaw: a } }))
    this.emit({ kind: "event", entry })
  }
}

/** The element an event patches, or null. Used to light it up in the demo app. */
export function targetOf(entry) {
  if (entry.type !== "datastar-patch-elements" || entry.warning) return null
  if (entry.args.selector) return document.querySelector(entry.args.selector)
  const [id] = topIds(entry.args.elements ?? "")
  return id ? document.getElementById(id) : null
}

/** A short label for an event's target: `#log · append`, or the signal names it sets. */
export function summary(entry) {
  const a = entry.args
  if (entry.type === "datastar-patch-elements") {
    const mode = a.mode || "outer"
    const target = a.selector || (topIds(a.elements ?? "")[0] ? `#${topIds(a.elements)[0]}` : "?")
    return `${target} · ${mode}`
  }
  if (entry.type === "datastar-patch-signals") {
    try {
      const flat = []
      const walk = (o, p) => {
        for (const [k, v] of Object.entries(o)) v && typeof v === "object" ? walk(v, `${p}${k}.`) : flat.push(`${p}${k}`)
      }
      walk(JSON.parse(a.signals), "")
      return flat.join(" ")
    } catch {
      return a.signals
    }
  }
  return entry.type
}

export const kb = (bytes) => (bytes < 1000 ? `${bytes} B` : `${(bytes / 1000).toFixed(1)} kB`)
export const fmt = (v) => (v === undefined ? "—" : typeof v === "string" ? `"${v}"` : JSON.stringify(v))
