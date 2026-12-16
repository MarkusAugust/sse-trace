// Records the streams the website's demo plays back. Starts the test app (test/app.mjs), requests each demo route
// the way Datastar would, and writes the response chunks with the time each arrived to data/streams.json.
//
//   bun run record
//
// On the page, js/replay-fetch.js answers Datastar's requests with these chunks on the same clock, so Datastar, the
// extension's inject.js and the real panel all see what the test app sent.
import { writeFile } from 'node:fs/promises';
import { startApp } from '../../test/app.mjs';

const OUT = new URL('../data/streams.json', import.meta.url);

// The test app's route, the path the demo uses for it, and how Datastar calls it.
const ROUTES = [
  ['/deploy', '/demo/deploy', 'POST'],
  ['/metrics', '/demo/metrics', 'GET'],
  ['/bad', '/demo/bad', 'GET'],
];

const app = await startApp();
const origin = new URL(app.url).origin;

async function record(path, method) {
  const url = new URL(path, origin);
  const init = { method, headers: { 'Datastar-Request': 'true' } };
  if (method === 'GET') url.searchParams.set('datastar', '{}');
  else {
    init.headers['Content-Type'] = 'application/json';
    init.body = '{}';
  }
  const start = performance.now();
  const res = await fetch(url, init);
  const chunks = [];
  const decoder = new TextDecoder();
  for await (const chunk of res.body) chunks.push({ t: Math.round(performance.now() - start), text: decoder.decode(chunk, { stream: true }) });
  return { status: res.status, contentType: res.headers.get('content-type'), chunks };
}

try {
  const routes = {};
  for (const [path, demo, method] of ROUTES) {
    let rec;
    // /metrics drops the first connection on purpose. The page plays that drop itself, so record the attempt after.
    for (let i = 0; i < 3 && !rec; i++) rec = await record(path, method).catch(() => null);
    if (!rec) throw new Error(`Could not record ${path}`);
    routes[demo] = { method, ...rec };
  }
  await writeFile(OUT, `${JSON.stringify({ recordedFrom: 'test/app.mjs', datastar: '1.0.5', routes }, null, 1)}\n`);
  for (const [path, r] of Object.entries(routes)) console.log(`${path}: ${r.chunks.length} chunks, ${r.chunks.at(-1)?.t ?? 0} ms`);
} finally {
  app.close();
}
