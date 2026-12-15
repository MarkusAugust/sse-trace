// End-to-end tests: the extension in a real browser, in the real DevTools, against a real Datastar page.
// The tests share one browser and run in order.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startApp } from './app.mjs';
import { startBrowser, until } from './browser.mjs';

let app;
let browser;
let page;
let panel;

before(async () => {
  app = await startApp();
  browser = await startBrowser(app.url);
  ({ page, panel } = browser);
  await until('Datastar to start', () => page.eval(`document.querySelector('#hits')?.textContent === '0'`));
  // Until then the panel reconstructs the signals from the requests, and says so.
  await until('the panel to follow the signals', () => page.eval('window.__sseTrace.status().watching'));
});

after(async () => {
  await browser?.close();
  app?.close();
});

const text = () => panel.eval('document.body.innerText');
const trigger = (id) => page.eval(`document.getElementById('${id}').click()`);
const press = (selector) =>
  until(`the button ${selector}`, () =>
    panel.eval(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b || b.disabled) return false; b.click(); return true; })()`));
const pressText = (label) =>
  until(`the button "${label}"`, () =>
    panel.eval(`(() => { const b = [...document.querySelectorAll('button')].find((x) => !x.disabled && x.textContent.trim() === ${JSON.stringify(label)}); b?.click(); return !!b; })()`));
// The panel shows headings in capitals, so compare without case.
const shows = async (...parts) => {
  for (const part of parts) await until(`"${part}" in the panel`, async () => (await text()).toLowerCase().includes(part.toLowerCase()));
};
// The selected request, as the panel's own data.
const selected = (expr) => panel.eval(`(() => { const s = DSPanel.selectedStream; return s ? (${expr}) : null; })()`);
const settled = (path) =>
  until(`${path} to close`, () => selected(`new URL(s.url).pathname === ${JSON.stringify(path)} && !!s.closed`));
const view = (name) => press(`.tab[data-view="${name}"]`);

test('shows every event of a stream and leaves the page alone', async () => {
  await trigger('search');
  await settled('/search');
  assert.equal(await selected('s.events.length'), 8);
  assert.equal(await selected('s.closed.reason'), 'completed');
  assert.equal(await page.eval(`document.querySelector('#result').textContent`), 'row 4');
  assert.equal(await page.eval(`document.querySelector('#hits').textContent`), '4');
  await shows('/search', 'Events (8)', '8 events');
});

test('shows what a patch changed', async () => {
  await pressText('Open all');
  await shows('Show in Elements', 'Show in Signals', 'live state');
  const changes = await selected(`s.events.flatMap((e) => e.meta.sigDiff?.rows.map((r) => [r.path, r.before, r.after]) ?? [])`);
  assert.deepEqual(changes, [['hits', 0, 1], ['hits', 1, 2], ['hits', 2, 3], ['hits', 3, 4]]);
});

test('shows the signals sent with a POST and what changed since the previous request', async () => {
  await trigger('save');
  await settled('/save');
  await shows('Body (signals)', 'Changed since previous');
  assert.deepEqual(await selected('DSPanel.sentSignals(s)'), { query: 'shoes', filter: { year: 2026 }, hits: 4 });
});

test('resends a request via Datastar', async () => {
  const before = await panel.eval('DSPanel.selected');
  await press('.rs-main');
  await until('the resent request', () => selected(`s.key !== ${JSON.stringify(before)} && !!s.closed`));
  await shows('resent');
  assert.equal(await page.eval(`document.querySelector('#hits').textContent`), '99');
});

test('checks the JSON while a request is edited', async () => {
  await press('.rs-edit-btn');
  await until('the edit form', () => panel.eval(`!!document.querySelector('.rs-text')`));
  await panel.eval(`(() => { const t = document.querySelector('.rs-text'); t.value = '{"hits": 5,}'; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await shows('A comma after the last property is not allowed in JSON', 'Line 1, column');
  await press('.rs-close');
});

test('warns about mistakes Datastar ignores or only logs', async () => {
  await trigger('bad');
  await settled('/bad');
  await shows(
    'Unknown mode "innner"',
    'Selector #nope matched nothing',
    'Outdated event "merge-fragments"',
    'Invalid JSON in signals',
    'Warnings (4)',
  );
});

test('shows the body of an error response', async () => {
  await trigger('error');
  await settled('/error');
  assert.equal(await selected('s.status'), 500);
  await shows('the server says boom', 'Response with status 500');
});

test('links retries into a chain and shows when Datastar gives up', async () => {
  await trigger('flaky');
  await shows('✕ gave up', '↻ attempt 3');
});

test('simulates a network error, and Datastar retries', async () => {
  await trigger('long');
  await until('the open stream', () => selected(`s.url.includes('/long') && !s.closed && s.events.length > 2`));
  const first = await panel.eval('DSPanel.selected');
  await press('.cut-fail');
  await until('a new attempt', () => selected(`s.key !== ${JSON.stringify(first)} && s.url.includes('/long') && s.events.length > 0`), 15_000);
  assert.equal(await panel.eval(`DSPanel.streams.get(${JSON.stringify(first)}).closed.reason`), 'simulated network error');
});

test('aborts a stream without a retry or an error', async () => {
  await press('.cut-abort');
  await until('the stream to close', () => selected('!!s.closed'));
  assert.equal(await selected('s.closed.reason'), 'aborted from SSE Trace');
  assert.equal(await selected('!!DSPanel.isErrorClose(s)'), false);
  // Datastar says how it took the abort: it either finishes or announces a retry.
  const phases = () => selected('DSPanel.lifecycle.entries(s).map((e) => e.phase)');
  await until('Datastar to react', async () => (await phases()).some((p) => p === 'finished' || p === 'retrying'));
  assert.ok(!(await phases()).includes('retrying'), 'Datastar is about to retry');
});

test('shows the signals of the page, local ones included', async () => {
  await view('signals');
  await shows('Current signals', '_open', 'History');
  const signals = await page.eval('window.__sseTrace.signals()');
  assert.equal(signals._open, true);
  assert.equal(signals.query, 'shoes');
});

test('shows all requests on one timeline', async () => {
  await view('timeline');
  await shows('requests over');
  assert.equal(await panel.eval(`document.querySelectorAll('.wf-row').length`), await panel.eval('DSPanel.streams.size'));
  await view('requests');
});

test('queues messages while paused, and loses none', async () => {
  const before = await panel.eval('DSPanel.streams.size');
  await press('.rec-pause');
  await trigger('save');
  await shows('queued');
  assert.equal(await panel.eval('DSPanel.streams.size'), before);
  await press('.rec-pause');
  await settled('/save');
  assert.equal(await panel.eval('DSPanel.streams.size'), before + 1);
});

test('highlights an element on the page and cleans up after itself', async () => {
  assert.equal(await page.eval(`window.__sseTrace.highlight('#result').found`), 1);
  assert.equal(await page.eval(`!!document.querySelector('sse-trace-overlay')`), true);
  await page.eval('window.__sseTrace.highlight(null)');
  assert.equal(await page.eval(`!!document.querySelector('sse-trace-overlay')`), false);
});

test('keeps working after the page is reloaded', async () => {
  await page.send('Page.reload');
  await until('an empty list', () => panel.eval('DSPanel.streams.size === 0'));
  await until('Datastar to start again', () => page.eval(`document.querySelector('#hits')?.textContent === '0'`));
  await trigger('search');
  await settled('/search');
  assert.equal(await selected('s.events.length'), 8);
});

test('the panel logged no errors', () => {
  assert.deepEqual(browser.errors, []);
});
