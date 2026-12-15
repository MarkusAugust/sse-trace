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

export async function startApp() {
  const bundle = await datastarBundle();
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const sse = () => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const elements = (html) => res.write(`event: datastar-patch-elements\ndata: elements ${html}\n\n`);
    const signals = (obj) => res.write(`event: datastar-patch-signals\ndata: signals ${JSON.stringify(obj)}\n\n`);
    switch (path) {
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
