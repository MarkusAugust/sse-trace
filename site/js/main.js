/*
 * The page's own script: registers the Rocket components and lights up the warning the demo sends on purpose.
 * Datastar itself comes with the Rocket bundle, which the components import.
 */

import "./trace-replay.js"
import "./trace-views.js"
import { bus } from "./stream.js"

const live = document.querySelector("[data-live-warning]")
const text = live?.querySelector("[data-live-text]")
const resting = text?.textContent

bus.addEventListener("trace", ({ detail }) => {
  if (!live) return
  if (detail.kind === "reset") {
    delete live.dataset.caught
    text.textContent = resting
  } else if (detail.kind === "event" && detail.entry.warning) {
    live.dataset.caught = ""
    text.textContent = `Caught in the demo at ${(detail.entry.at / 1000).toFixed(3)} s: ${detail.entry.warning.title}.`
  }
})
