// The page under test: a small Datastar app with streams that behave well and streams that do not.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const DATASTAR = '1.0.5';
const SHA256 = '7380e0344b7f937d80ad70ededa1c28578173157ee4748be1850991491d911fd';
const CACHE = new URL('./.cache/', import.meta.url);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// The free, open source client, downloaded once from its release tag and checked against a fixed checksum.
async function datastarBundle() {
  const file = new URL(`datastar-${DATASTAR}.js`, CACHE);
  let bundle = await readFile(file).catch(() => null);
  if (!bundle || sha256(bundle) !== SHA256) {
    const url = `https://raw.githubusercontent.com/starfederation/datastar/v${DATASTAR}/bundles/datastar.js`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not download Datastar: ${res.status} ${url}`);
    bundle = Buffer.from(await res.arrayBuffer());
    if (sha256(bundle) !== SHA256) throw new Error('The downloaded Datastar bundle has the wrong checksum');
    await mkdir(CACHE, { recursive: true });
    await writeFile(file, bundle);
  }
  return bundle;
}

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>SSE Trace test app</title>
<script type="module" src="/datastar.js"></script>
<body data-signals="{query: 'shoes', filter: {year: 2026}, hits: 0, _open: true}">
  <button id="search" data-on:click="@get('/search')">search</button>
  <button id="save" data-on:click="@post('/save')">save</button>
  <button id="bad" data-on:click="@get('/bad')">bad</button>
  <button id="flaky" data-on:click="@get('/flaky', {retryInterval: 100, retryMaxCount: 2})">flaky</button>
  <button id="error" data-on:click="@get('/error')">error</button>
  <button id="long" data-on:click="@get('/long')">long</button>
  <div id="result">-</div>
  <output id="hits" data-text="$hits"></output>
</body>`;

// Events that Datastar ignores or only logs.
const BAD_EVENTS = [
  'event: datastar-patch-elements\ndata: mode innner\ndata: selector #result\ndata: elements <p>x</p>',
  'event: datastar-patch-elements\ndata: mode inner\ndata: selector #nope\ndata: elements <p>x</p>',
  'event: datastar-merge-fragments\ndata: fragments <p>x</p>',
  'event: datastar-patch-signals\ndata: signals {hits: oops(',
];

// The demo the website plays back (site/scripts/record.mjs): a deploy that streams its progress, with one patch whose
// target does not exist, and a metrics stream whose first attempt is dropped so that Datastar retries it.
const DEPLOY = [
  [{ deploy: { stage: 'queued', progress: 0 } }, ['outer', null, '<ol id="log" class="demo__log"></ol><div id="toasts" class="demo__toasts"></div>']],
  [{ deploy: { stage: 'build', progress: 0.08 } }, ['outer', null, '<span id="status" class="lt-badge" data-color="warning">building</span>']],
  [null, ['append', '#log', '<li><b>build</b> bundling 14 modules</li>']],
  [{ deploy: { progress: 0.27 } }, ['append', '#log', '<li><b>build</b> 48.2 kB → 13.9 kB gzip</li>']],
  [{ deploy: { stage: 'test', progress: 0.41 } }, ['outer', null, '<span id="status" class="lt-badge" data-color="warning">testing</span>']],
  [null, ['append', '#log', '<li><b>test</b> 212 passed</li>']],
  [null, ['append', '#toast-stack', '<div class="toast">Tests green</div>']],
  [{ deploy: { stage: 'ship', progress: 0.66 } }, ['outer', null, '<span id="status" class="lt-badge" data-color="warning">shipping</span>']],
  [null, ['append', '#log', '<li><b>ship</b> eu-north · us-east · ap-south</li>']],
  [{ deploy: { progress: 0.88 } }, ['append', '#log', '<li><b>ship</b> edge cache warmed</li>']],
  [{ deploy: { stage: 'live', progress: 1 } }, ['outer', null, '<span id="status" class="lt-badge" data-color="success">live</span>']],
  [null, ['append', '#toasts', '<div class="toast">Deployed a4c3dab to 3 regions</div>']],
];

export async function startApp() {
  const bundle = await datastarBundle();
  let metricsAttempts = 0;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const sse = () => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const elements = (html) => res.write(`event: datastar-patch-elements\ndata: elements ${html}\n\n`);
    const signals = (obj) => res.write(`event: datastar-patch-signals\ndata: signals ${JSON.stringify(obj)}\n\n`);
    const patch = (mode, selector, html) =>
      res.write(
        `event: datastar-patch-elements\n${mode === 'outer' ? '' : `data: mode ${mode}\n`}` +
          `${selector ? `data: selector ${selector}\n` : ''}data: elements ${html}\n\n`,
      );
    switch (path) {
      case '/deploy':
        sse();
        for (const [sig, el] of DEPLOY) {
          if (sig) signals(sig);
          if (el) patch(...el);
          await wait(140 + Math.round(Math.random() * 160));
        }
        return res.end();
      case '/metrics':
        if (++metricsAttempts === 1) return req.socket.destroy();
        sse();
        for (const [p50, rps] of [[41, 0.8], [38, 1.1], [36, 1.4], [37, 1.6], [35, 1.9]]) {
          patch('outer', null, `<dl id="metrics" class="demo__metrics"><dt>p50</dt><dd>${p50} ms</dd><dt>rps</dt><dd>${rps}k</dd><dt>errors</dt><dd>0.0%</dd></dl>`);
          signals({ deploy: { rps: rps * 1000 } });
          await wait(260);
        }
        return res.end();
      case '/':
        return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
      case '/datastar.js':
        return res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle);
      case '/search':
        sse();
        for (let i = 1; i <= 4; i++) {
          elements(`<div id="result">row ${i}</div>`);
          signals({ hits: i });
          await wait(50);
        }
        return res.end();
      case '/save':
        sse();
        signals({ hits: 99, filter: { year: 2027 } });
        return res.end();
      case '/bad':
        sse();
        for (const event of BAD_EVENTS) {
          res.write(`${event}\n\n`);
          await wait(50);
        }
        return res.end();
      case '/flaky':
        return req.socket.destroy();
      case '/error':
        return res.writeHead(500, { 'content-type': 'text/plain' }).end('the server says boom');
      case '/long':
        sse();
        for (let i = 0; !res.destroyed && i < 600; i++) {
          signals({ hits: i });
          await wait(100);
        }
        return res.end();
      default:
        return res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
