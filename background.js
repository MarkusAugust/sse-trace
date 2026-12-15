// Routes messages from the tabs to the DevTools panel that belongs to the same tab,
// and keeps a short buffer so the panel can show what happened before it was opened.
const MAX_ITEMS = 2000;
const MAX_SIGNALS = 50; // `signals` messages can be large; keep only the last ones in the buffer
const ports = new Map(); // tabId -> Set<Port>
const buffers = new Map(); // tabId -> item[]

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sse-trace-panel') return;
  let tabId = null;

  port.onMessage.addListener((msg) => {
    if (msg.kind === 'init') {
      tabId = msg.tabId;
      if (!ports.has(tabId)) ports.set(tabId, new Set());
      ports.get(tabId).add(port);
      port.postMessage({ kind: 'backlog', items: buffers.get(tabId) || [] });
    } else if (msg.kind === 'clear' && tabId != null) {
      buffers.set(tabId, []);
    }
  });

  port.onDisconnect.addListener(() => {
    if (tabId == null) return;
    const set = ports.get(tabId);
    set?.delete(port);
    // The last panel for the tab was closed: remove the highlight and stop watching signals in the page.
    if (!set || set.size === 0) {
      chrome.tabs.sendMessage(tabId, { kind: 'sse-trace-ctl', cmd: 'panel-closed' }, { frameId: 0 }).catch(() => {});
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.kind !== 'sse-trace' || !sender.tab || sender.frameId !== 0) return;
  const tabId = sender.tab.id;
  const item = msg.payload;
  const buf = buffers.get(tabId) || [];
  buf.push(item);
  if (item?.type === 'signals') {
    let n = 0;
    for (const it of buf) if (it?.type === 'signals') n++;
    if (n > MAX_SIGNALS) {
      const i = buf.findIndex((it) => it?.type === 'signals');
      if (i !== -1) buf.splice(i, 1);
    }
  }
  if (buf.length > MAX_ITEMS) buf.splice(0, buf.length - MAX_ITEMS);
  buffers.set(tabId, buf);
  ports.get(tabId)?.forEach((p) => p.postMessage({ kind: 'item', item }));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  buffers.delete(tabId);
  ports.delete(tabId);
});
