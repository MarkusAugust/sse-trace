// A headless Chromium for the site's test and for the share card. Talks to the browser over the Chrome DevTools
// Protocol, so no packages are needed, the same way test/browser.mjs does for the extension.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const CANDIDATES = [
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

const TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** Serves dist/ on a free port. */
export async function serveDist({ port = 0 } = {}) {
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    const file = join(dist, path === '/' ? 'index.html' : path);
    if (!file.startsWith(dist)) return res.writeHead(404).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, port ? 'localhost' : '127.0.0.1', resolve));
  return { url: `http://${port ? 'localhost' : '127.0.0.1'}:${server.address().port}/`, close: () => server.close() };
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

/** Starts a headless browser with one page. `errors` collects exceptions and console errors from the page. */
export async function startHeadless({ width = 1440, height = 1000, mobile = false, reducedMotion = false } = {}) {
  const binary = process.env.BROWSER || CANDIDATES.find((path) => existsSync(path));
  if (!binary) throw new Error('No Chromium browser found. Set BROWSER to the path of one.');
  const profile = await mkdtemp(join(tmpdir(), 'sse-trace-site-'));
  const args = [`--user-data-dir=${profile}`, '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--hide-scrollbars', `--window-size=${width},${height}`];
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
    const target = await until('the page', async () => (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.type === 'page'));
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    const errors = [];
    cdp.on(({ method, params, sessionId: s }) => {
      if (s !== sessionId) return;
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map((a) => a.value ?? a.description).join(' '));
      if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.push(`${params.entry.text} ${params.entry.url ?? ''}`);
    });
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (reducedMotion) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const page = {
      send,
      eval: async (expression) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      goto: async (url) => {
        await send('Page.navigate', { url });
        await until('the page to load', () => page.eval('document.readyState === "complete"'), 20_000);
      },
      screenshot: async (opts = {}) => Buffer.from((await send('Page.captureScreenshot', { format: 'png', ...opts })).data, 'base64'),
    };
    return { page, errors, close };
  } catch (err) {
    await close();
    throw err;
  }
}
