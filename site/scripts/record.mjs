// Records the demo that the website plays back. Starts the test app (test/app.mjs), sends the requests Datastar would
// send for the deploy demo, and writes every SSE event with the time it arrived to data/replay.json.
//
//   node scripts/record.mjs
//
// The page applies the events with the real Datastar, so what you see in the hero is what the test app sent.
import { writeFile } from 'node:fs/promises';
import { startApp } from '../../test/app.mjs';

const OUT = new URL('../data/replay.json', import.meta.url);
const RETRY_INTERVAL = 700;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const app = await startApp();
const origin = new URL(app.url).origin;
const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);

// Splits a stream into SSE events as Datastar reads them: blocks separated by a blank line, `event:` and `data:` lines.
function parse(block) {
  let type = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  return { type, data };
}

async function attempt(method, path, signals) {
  const start = now();
  const url = new URL(path, origin);
  const init = { method, headers: { 'Datastar-Request': 'true' } };
  if (method === 'GET') url.searchParams.set('datastar', JSON.stringify(signals));
  else {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(signals);
  }
  try {
    const res = await fetch(url, init);
    const events = [];
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      const t = now() - start;
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (block.trim()) events.push({ t, ...parse(block), bytes: new TextEncoder().encode(`${block}\n\n`).length });
      }
    }
    return { start, end: now(), status: res.status, contentType: res.headers.get('content-type'), events };
  } catch {
    return { start, end: now(), error: 'network error', events: [] };
  }
}

// A request with Datastar's retry: a dropped connection is tried again after the retry interval.
async function request(method, path, signals) {
  const attempts = [];
  for (let i = 0; i < 3; i++) {
    const a = await attempt(method, path, signals);
    attempts.push(a);
    if (!a.error) break;
    await wait(RETRY_INTERVAL);
  }
  return { method, path, signals, attempts };
}

try {
  const requests = [];
  requests.push(await request('POST', '/deploy', { deploy: { stage: 'idle', progress: 0, rps: 0 } }));
  await wait(500);
  requests.push(await request('GET', '/metrics', { deploy: { stage: 'live', progress: 1, rps: 0 } }));
  const replay = { recordedFrom: 'test/app.mjs', datastar: '1.0.5', duration: now(), requests };
  await writeFile(OUT, `${JSON.stringify(replay, null, 1)}\n`);
  const events = requests.flatMap((r) => r.attempts).reduce((n, a) => n + a.events.length, 0);
  console.log(`Wrote data/replay.json: ${requests.length} requests, ${events} events, ${replay.duration} ms`);
} finally {
  app.close();
}
