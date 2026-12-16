// The website in a headless browser. The demo runs the extension's real panel, so these check that the pieces meet:
// the recorded streams reach Datastar through the extension's inject.js, Datastar patches the demo app, and the panel
// in its iframe shows the requests with their warnings and retries. Run `bun run build` first; the test serves dist/.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { serveDist, startHeadless, until } from '../scripts/browser.mjs';

let server;
before(async () => {
  server = await serveDist();
});
after(() => server?.close());

async function open(options) {
  const browser = await startHeadless(options);
  await browser.page.goto(server.url);
  return browser;
}

const panelText = 'document.querySelector(".frame__iframe")?.contentDocument?.body.innerText ?? ""';

test('the deploy runs once, cleanly, and the real panel shows it', async () => {
  const { page, errors, close } = await open();
  try {
    await until('the deploy to go live', () => page.eval('document.getElementById("status").textContent === "live"'), 15_000);
    assert.equal(await page.eval('document.querySelectorAll("#log li").length'), 5, 'Datastar patched the log');
    assert.equal(await page.eval('document.querySelector(".demo progress").value'), 1, 'patch-signals reached the progress bar');
    await until('the request in the panel', async () => (await page.eval(panelText)).includes('/demo/deploy'));
    assert.equal((await page.eval(panelText)).includes('WARNINGS ('), false, 'the first thing anyone sees has no warnings');
    // Each install step is a line or two, not a column of single words.
    assert.ok(await page.eval('Math.max(...[...document.querySelectorAll(".steps li")].map((li) => li.offsetHeight)) < 120'), 'the install steps read as sentences');
    const body = await page.eval('JSON.stringify(window.__sseTrace.signals().deploy)');
    assert.equal(body, '{"stage":"live","progress":1,"rps":0}', 'the app’s signals are the page’s own, not scoped by Rocket');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('a dropped connection is retried by Datastar and shown as such', async () => {
  const { page, errors, close } = await open();
  try {
    await until('the deploy to go live', () => page.eval('document.getElementById("status").textContent === "live"'), 15_000);
    await page.eval('[...document.querySelectorAll(".demo__buttons button")].find((b) => b.textContent === "Drop and retry").click(), true');
    await until('the metrics in the app', () => page.eval('document.querySelector("#metrics dd").textContent.includes("ms")'), 10_000);
    await until('the metrics request in the panel', async () => (await page.eval(panelText)).includes('/demo/metrics'));
    // The dropped connection is a real network error now, and the browser logs it. Nothing else may be.
    assert.deepEqual(errors.filter((e) => !/ERR_FAILED .*\/demo\/metrics/.test(e)), []);
    assert.equal(errors.length, 1, 'exactly one dropped connection');
  } finally {
    await close();
  }
});

test('the bad stream gets its warnings in the panel', async () => {
  const { page, close } = await open();
  try {
    await until('the deploy to go live', () => page.eval('document.getElementById("status").textContent === "live"'), 15_000);
    await page.eval('[...document.querySelectorAll(".demo__buttons button")].find((b) => b.textContent === "Send a bad stream").click(), true');
    await until('the bad request with its warnings', async () => {
      const text = await page.eval(panelText);
      return text.includes('/demo/bad') && text.includes('WARNINGS (');
    });
    // Datastar logs these mistakes in the console, as it would in any app. That is the point of the button.
  } finally {
    await close();
  }
});

test('a phone gets the screenshot instead of the live panel, and no sideways scrolling', async () => {
  const { page, errors, close } = await open({ width: 390, height: 844, mobile: true });
  try {
    await until('the screenshot', () => page.eval('document.querySelector(".frame__still img").currentSrc.endsWith("/demo.png")'));
    assert.equal(await page.eval('document.querySelector(".frame__iframe")'), null, 'no panel is loaded');
    assert.equal(await page.eval('document.documentElement.scrollWidth'), 390);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

// With SSE Trace installed, its own inject.js wraps fetch before anything on the page runs. The demo's server has to
// answer below that (the service worker), or the panel stays empty. This is the case most visitors are in.
test('with SSE Trace installed, the demo still reaches the panel', async () => {
  const { startBrowser } = await import('../../test/browser.mjs');
  const browser = await startBrowser(server.url);
  try {
    const { page } = browser;
    await until('the deploy to go live', () => page.eval('document.getElementById("status")?.textContent === "live"'), 20_000);
    await until('the request in the panel on the page', async () => (await page.eval(panelText)).includes('/demo/deploy'), 10_000);
    assert.equal(await page.eval('!!navigator.serviceWorker.controller'), true, 'the service worker answers');
  } finally {
    await browser.close();
  }
});
