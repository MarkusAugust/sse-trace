/*
 * What bridge.js and background.js do in the extension, for a panel in an iframe on this page: keep what inject.js
 * posts, hand the panel a backlog when it connects, and then every new message. The panel runs its own harness mode
 * outside DevTools (window.__dsPanelFeed), and reaches the page through window.parent.__harnessPageEval, which is
 * what chrome.devtools.inspectedWindow.eval does in DevTools.
 */
(() => {
  const MAX_ITEMS = 2000
  const items = []
  let feed = null

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.source !== "sse-trace") return
    items.push(e.data)
    if (items.length > MAX_ITEMS) items.shift()
    feed?.({ kind: "item", item: e.data })
  })

  window.__harnessPageEval = (expr) => (0, eval)(expr)
  window.__sseTraceConnect = (panelFeed) => {
    feed = panelFeed
    feed({ kind: "backlog", items: items.slice() })
  }
})()
