// Writes og.png, the picture shown when a link to the site is shared: the top of the page in its still frame,
// 1600×840 scaled down to 1200×630. Run `bun run og` after the hero changes, and commit the result.
import { writeFile } from 'node:fs/promises';
import { serveDist, startHeadless, until } from './browser.mjs';

const server = await serveDist();
const browser = await startHeadless({ width: 1600, height: 840, reducedMotion: true });
try {
  const { page } = browser;
  await page.goto(server.url);
  await until('the still frame', () => page.eval('document.querySelectorAll(".tr-ev").length > 8'));
  await page.eval('document.fonts.ready.then(() => true)');
  const png = await page.screenshot({ clip: { x: 0, y: 0, width: 1600, height: 840, scale: 0.75 } });
  await writeFile(new URL('../og.png', import.meta.url), png);
  if (browser.errors.length) throw new Error(browser.errors.join('\n'));
  console.log('Wrote og.png');
} finally {
  await browser.close();
  server.close();
}
