// Takes the two pictures the site needs from the built page, after the demo has run:
//   og.png    the share card: the top of the page, 1600×840 scaled to 1200×630
//   demo.png  the demo frame with the real panel, shown on phones instead of the live demo
// Run `bun run shots` after the page or the panel changes, and commit the results.
import { writeFile } from 'node:fs/promises';
import { serveDist, startHeadless, until } from './browser.mjs';

// On localhost:8080, so the address bar and the URLs in the panel look like a developer's own machine.
const server = await serveDist({ port: 8080 });
const save = (name, png) => writeFile(new URL(`../${name}`, import.meta.url), png);

async function shoot(width, height, fn) {
  const browser = await startHeadless({ width, height });
  try {
    await browser.page.goto(server.url);
    await until('the deploy to finish', () => browser.page.eval('document.getElementById("status")?.textContent === "live"'), 20_000);
    await browser.page.eval('document.fonts.ready.then(() => true)');
    await new Promise((resolve) => setTimeout(resolve, 600));
    await fn(browser.page);
    if (browser.errors.length) throw new Error(browser.errors.join('\n'));
  } finally {
    await browser.close();
  }
}

try {
  await shoot(1600, 840, async (page) => save('og.png', await page.screenshot({ clip: { x: 0, y: 0, width: 1600, height: 840, scale: 0.75 } })));
  await shoot(1440, 1400, async (page) => {
    const r = await page.eval('(() => { const r = document.querySelector(".frame").getBoundingClientRect(); return { x: r.left, y: r.top + scrollY, width: r.width, height: r.height } })()');
    await save('demo.png', await page.screenshot({ clip: { ...r, scale: 1 }, captureBeyondViewport: true }));
  });
  console.log('Wrote og.png and demo.png');
} finally {
  server.close();
}
