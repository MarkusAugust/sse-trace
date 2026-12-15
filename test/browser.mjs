// Starts a Chromium browser with the extension loaded, opens the real DevTools and finds the SSE Trace panel.
// Talks to the browser over the Chrome DevTools Protocol, so no packages are needed.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTENSION = process.env.EXTENSION || fileURLToPath(new URL('..', import.meta.url));

// Google Chrome itself no longer accepts --load-extension, so look for Chromium browsers that do.
const CANDIDATES = [
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/brave-browser',
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls until `fn` returns something truthy. On timeout the error says what was being waited for.
export async function until(what, fn, timeout = 10_000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}${last instanceof Error ? ` (${last.message})` : ''}`);
    await wait(50);
  }
}

function connect(url) {
  const ws = new WebSocket(url);
  const calls = new Map();
  const listeners = [];
  let id = 0;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (!msg.id) return listeners.forEach((fn) => fn(msg));
    const call = calls.get(msg.id);
    calls.delete(msg.id);
    if (msg.error) call?.reject(new Error(msg.error.message));
    else call?.resolve(msg.result);
  };
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      calls.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ send, on: (fn) => listeners.push(fn), close: () => ws.close() });
    ws.onerror = () => reject(new Error(`Could not connect to ${url}`));
  });
}

// Runs in DevTools: clicks the panel's tab, wherever it sits in the shadow DOM.
const SELECT_PANEL = `(() => {
  const tabs = [];
  const walk = (node) => {
    if (node.nodeType === 1 && node.getAttribute('role') === 'tab') tabs.push(node);
    if (node.shadowRoot) walk(node.shadowRoot);
    for (const child of node.childNodes) walk(child);
  };
  walk(document.documentElement);
  const tab = tabs.find((t) => (t.getAttribute('aria-label') || t.textContent).includes('SSE Trace'));
  for (const type of tab ? ['mousedown', 'mouseup', 'click'] : []) tab.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true }));
  return !!tab;
})()`;

export async function startBrowser(url) {
  const binary = process.env.BROWSER || CANDIDATES.find((path) => existsSync(path));
  if (!binary) throw new Error('No Chromium browser found. Set BROWSER to the path of one. See CONTRIBUTING.md.');

  const profile = await mkdtemp(join(tmpdir(), 'sse-trace-'));
  await mkdir(join(profile, 'Default'));
  const preferences = { devtools: { preferences: { currentDockState: '"bottom"' } } };
  await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify(preferences));

  const args = [
    `--user-data-dir=${profile}`,
    `--load-extension=${EXTENSION}`,
    `--disable-extensions-except=${EXTENSION}`,
    '--remote-debugging-port=0',
    '--auto-open-devtools-for-tabs',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--window-size=1400,1000',
  ];
  // The sandbox is not available to root or on GitHub's runners.
  if (process.env.CI || process.getuid?.() === 0) args.push('--no-sandbox');
  const child = spawn(binary, [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let cdp;

  const close = async () => {
    await cdp?.send('Browser.close').catch(() => {});
    cdp?.close();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  try {
    let log = '';
    child.stderr.on('data', (chunk) => (log += chunk));
    const endpoint = await until('the browser to start', () => log.match(/DevTools listening on (ws:\S+)/)?.[1], 30_000);
    cdp = await connect(endpoint);

    const errors = [];
    const sessions = new Map();
    cdp.on(({ method, params, sessionId }) => {
      if (sessions.get(sessionId) !== 'panel') return;
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map((a) => a.value ?? a.description).join(' '));
    });

    const find = (what, test) =>
      until(what, async () => (await cdp.send('Target.getTargets', { filter: [{}] })).targetInfos.find(test), 20_000);

    const attach = async (name, target) => {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      sessions.set(sessionId, name);
      await cdp.send('Runtime.enable', {}, sessionId);
      return {
        eval: async (expression) => {
          const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true };
          const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', params, sessionId);
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        },
        send: (method, params) => cdp.send(method, params, sessionId),
      };
    };

    const page = await attach('page', await find('the page', (t) => t.type === 'page' && t.url === 'about:blank'));
    const devtools = await attach('devtools', await find('DevTools', (t) => t.type === 'page' && t.url.startsWith('devtools://')));
    await until('the SSE Trace tab in DevTools', () => devtools.eval(SELECT_PANEL), 20_000);
    const panel = await attach('panel', await find('the SSE Trace panel', (t) => /^chrome-extension:.*\/panel\.html/.test(t.url)));
    await until('the panel to load', () => panel.eval('!!window.DSPanel'));
    // Open the page only now. A page that loads before the browser has started the extension does not get its scripts.
    await page.send('Page.navigate', { url });
    await until('the extension to start in the page', () => page.eval('window.__sseTraceLoaded === true'));
    return { page, panel, errors, close };
  } catch (err) {
    await close();
    throw err;
  }
}
