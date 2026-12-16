/*
 * <trace-demo>: the DevTools half of the demo, with the real SSE Trace panel in it.
 *
 * The demo app stays outside this element on purpose: Rocket scopes the signals of markup inside a component, and the
 * app's signals have to be the page's own, as in any Datastar app. The markup is in index.html; this component adds
 * the panel. On a wide screen it loads the extension's own
 * panel.html (copied to /ext/ by the build) into an iframe, turns on its dark theme, connects it to the bridge and
 * runs the deploy once so the panel is not empty. On a narrow screen it loads nothing, and the screenshot in the
 * markup stands in.
 */

import { rocket } from "/vendor/datastar-rocket.js"

const wide = matchMedia("(min-width: 760px)")

rocket("trace-demo", {
  mode: "light",

  setup: ({ host, cleanup }) => {
    const url = document.querySelector(".frame__url")
    if (url) url.textContent = `${location.host}/`
    if (!wide.matches) return
    const slot = host.querySelector("[data-panel]")
    const frame = document.createElement("iframe")
    frame.src = "/ext/panel.html"
    frame.title = "SSE Trace panel"
    frame.className = "frame__iframe"

    let timer = 0
    frame.addEventListener("load", () => {
      const win = frame.contentWindow
      win.document.documentElement.classList.add("dark")
      const connect = () => {
        if (!win.__dsPanelReady) return (timer = setTimeout(connect, 30))
        window.__sseTraceConnect(win.__dsPanelFeed)
        host.dataset.ready = ""
        /* Run the deploy once, so the first thing anyone sees is a panel at work. */
        window.__demoReady.then(() => {
          timer = setTimeout(() => document.querySelector("[data-autoplay]")?.click(), 500)
        })
      }
      connect()
    })
    cleanup(() => clearTimeout(timer))
    slot.replaceChildren(frame)
  },
})
