// Renders art/art.html into frames with headless Chrome, then art/build.py
// packs them into animated WebP + static PNG.
//   npm i --no-save puppeteer-core && node art/render.mjs <outDir> [frames]
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { default: puppeteer } = await import(process.env.PUPPETEER_PATH ?? 'puppeteer-core');
const out = process.argv[2] ?? 'art/frames';
const frames = Number(process.argv[3] ?? 48);
const chrome =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 512, height: 512, deviceScaleFactor: 1 });
const html = join(dirname(fileURLToPath(import.meta.url)), 'art.html');
await page.goto(pathToFileURL(html).href);
await page.waitForFunction('window.ready === true');
const modes = process.env.MODES?.split(',') ?? (await page.evaluate('window.MODES'));

for (const mode of modes) {
  const dir = join(out, mode);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < frames; i++) {
    await page.evaluate((m, t) => window.render(m, t), mode, i / frames);
    await page.screenshot({
      path: join(dir, `${String(i).padStart(3, '0')}.png`),
      clip: { x: 0, y: 0, width: 512, height: 512 },
      omitBackground: true,
    });
  }
  console.log(`${mode}: ${frames} frames`);
}
await browser.close();
