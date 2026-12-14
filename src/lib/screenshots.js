// Headless-Chromium capture of rendered conversation HTML.
//  - captureTall: one long image of the whole day (header at top, full content)
//  - capturePages: phone-screen-sized images, broken at message boundaries so
//    bubbles are never cut, with the header pinned on every page
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';

export async function launchBrowser() {
  return puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--force-color-profile=srgb', '--font-render-hinting=none', '--hide-scrollbars'],
  });
}

async function newPage(browser, width, height, scale) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: scale });
  return page;
}

export async function captureTall(browser, htmlPath, outPath, { width = 390, scale = 3 } = {}) {
  const page = await newPage(browser, width, 900, scale);
  await page.goto('file://' + htmlPath, { waitUntil: 'networkidle0' });
  await page.evaluate(async () => {
    // ensure lazy images are loaded for a full-page capture
    document.querySelectorAll('img').forEach((i) => (i.loading = 'eager'));
    await Promise.all(
      [...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; }))
    );
  });
  await page.screenshot({ path: outPath, fullPage: true });
  await page.close();
  return outPath;
}

export async function capturePages(
  browser,
  htmlPath,
  outDir,
  baseName,
  { width = 390, height = 844, scale = 3 } = {}
) {
  const page = await newPage(browser, width, height, scale);
  await page.goto('file://' + htmlPath, { waitUntil: 'networkidle0' });

  // Pin the header, pad the thread beneath it, and load all images.
  const headerH = await page.evaluate(async () => {
    document.querySelectorAll('img').forEach((i) => (i.loading = 'eager'));
    await Promise.all(
      [...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; }))
    );
    const header = document.querySelector('.imsg-header');
    const h = header ? Math.ceil(header.getBoundingClientRect().height) : 0;
    const thread = document.querySelector('.thread');
    if (thread) thread.style.paddingTop = h + 8 + 'px';
    return h;
  });

  // Collect document-space top/bottom of each top-level thread row.
  const rows = await page.evaluate(() => {
    const thread = document.querySelector('.thread');
    if (!thread) return [];
    const out = [];
    for (const el of thread.children) {
      const r = el.getBoundingClientRect();
      out.push({ top: r.top + window.scrollY, bottom: r.bottom + window.scrollY });
    }
    return out;
  });

  const avail = Math.max(40, height - headerH - 8); // usable content height per page (logical)
  // Plan a list of capture offsets (document-space tops placed just under the
  // header). Rows are greedily grouped to fill each frame; a single row taller
  // than one frame is sliced into consecutive stacked frames so nothing is cut.
  const segments = [];
  let i = 0;
  while (i < rows.length) {
    const startTop = rows[i].top;
    let j = i;
    while (j < rows.length && rows[j].bottom - startTop <= avail) j++;
    if (j === i) {
      // Oversized row (taller than one frame): walk down it a frame at a time.
      // A small overlap between slices keeps any line straddling a seam fully
      // readable on at least one frame (rather than bisected by the page break).
      const { top, bottom } = rows[i];
      const overlap = Math.min(40, Math.floor(avail * 0.12));
      const step = Math.max(40, avail - overlap);
      for (let segTop = top; segTop < bottom; segTop += step) segments.push(segTop);
      i = i + 1;
    } else {
      segments.push(startTop);
      i = j;
    }
  }
  if (!segments.length) segments.push(rows.length ? rows[0].top : 0);

  const written = [];
  let n = 0;
  for (const segTop of segments) {
    n++;
    // Scroll so this segment's top sits just under the pinned header, then
    // capture the viewport (the fixed header stays pinned on every page).
    const scrollY = Math.max(0, Math.round(segTop - headerH - 8));
    await page.evaluate((y) => window.scrollTo(0, y), scrollY);
    await new Promise((r) => setTimeout(r, 30)); // let layout settle
    const out = path.join(outDir, `${baseName}-${String(n).padStart(2, '0')}.png`);
    await page.screenshot({ path: out });
    written.push(out);
  }
  await page.close();
  return written;
}

/** Write an HTML string to a temp file and return its path (caller cleans up). */
export function writeTempHtml(html, tag = 'imsg') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tag + '-'));
  const p = path.join(dir, 'index.html');
  fs.writeFileSync(p, html);
  return p;
}
