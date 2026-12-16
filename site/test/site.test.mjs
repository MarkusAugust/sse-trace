// The website in a headless browser: the recording plays into the demo app through the real Datastar, the warning
// the demo sends is caught, reduced motion gives a still frame that can be stepped through, and a phone gets no
// sideways scrolling. Run `bun run build` first; the test serves dist/.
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

test('the stream plays into the demo app without errors', async () => {
  const { page, errors, close } = await open();
  try {
    await until('the first events in the panel', () => page.eval('document.querySelectorAll(".tr-ev").length > 0'));
    await until('Datastar to patch the log', () => page.eval('document.querySelectorAll("#log li").length >= 3'));
    await until('the deploy to go live', () => page.eval('document.getElementById("status").textContent === "live"'), 15_000);
    assert.equal(await page.eval('document.querySelector(".demo progress").value'), 1, 'patch-signals reached the progress bar');
    assert.equal(await page.eval('document.querySelector("[data-live-warning]").hasAttribute("data-caught")'), true, 'the missing target is flagged');
    await until('the retried metrics stream', () => page.eval('document.querySelector("#metrics dd").textContent.includes("ms")'), 15_000);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('with reduced motion the panel holds a still frame that can be stepped', async () => {
  const { page, errors, close } = await open({ reducedMotion: true });
  try {
    await until('the still frame', () => page.eval('document.querySelectorAll(".tr-ev").length > 0'));
    const still = await page.eval('Number(document.querySelector("trace-replay").getAttribute("still"))');
    assert.equal(await page.eval('document.querySelector(".tr-foot b:nth-of-type(1)") && document.querySelectorAll(".tr-foot b")[1].textContent'), String(still));
    assert.equal(await page.eval('document.querySelector(".tr").hasAttribute("data-playing")'), false, 'nothing plays by itself');
    await page.eval('[...document.querySelectorAll(".tr-btn")].find((b) => b.textContent === "Step").click(), true');
    await until('one more event', () => page.eval(`document.querySelectorAll(".tr-foot b")[1].textContent === "${still + 1}"`));
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('a phone gets no sideways scrolling', async () => {
  const { page, errors, close } = await open({ width: 390, height: 844, mobile: true });
  try {
    await until('the first events in the panel', () => page.eval('document.querySelectorAll(".tr-ev").length > 0'));
    assert.equal(await page.eval('document.documentElement.scrollWidth'), 390);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});
