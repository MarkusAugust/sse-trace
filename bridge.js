// Runs in the extension's isolated world and passes messages from inject.js on to the background,
// and control messages from the background (e.g. "the panel was closed") on to inject.js.
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.source !== 'sse-trace') return;
  try {
    chrome.runtime.sendMessage({ kind: 'sse-trace', payload: e.data }).catch(() => {});
  } catch {
    /* the extension was reloaded; ignore */
  }
});

try {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.kind !== 'sse-trace-ctl' || typeof msg.cmd !== 'string') return;
    window.postMessage({ source: 'sse-trace-ctl', cmd: msg.cmd }, '*');
  });
} catch {
  /* the extension was reloaded; ignore */
}
