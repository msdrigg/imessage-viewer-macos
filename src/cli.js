#!/usr/bin/env node
// imsg — export macOS iMessage conversations to a faithful iMessage-UI render,
// with optional per-date screenshots.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { openDB, DEFAULT_DB, listConversations, fetchMessages } from './lib/db.js';
import { resolveTarget, buildModel } from './lib/build.js';
import { renderHtml } from './lib/render.js';
import { buildSeries, renderGraphHtml } from './lib/graph.js';
import { launchBrowser, captureTall, capturePages, writeTempHtml } from './lib/screenshots.js';

// ---------- arg parsing ----------
function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) args.flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) args.flags[key] = true;
        else {
          args.flags[key] = next;
          i++;
        }
      }
    } else args._.push(a);
  }
  return args;
}

function slugify(s) {
  return (
    String(s || 'conversation')
      .replace(/[^\w\s.@+-]/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .slice(0, 60) || 'conversation'
  );
}

function parseDate(s, endOfDay = false) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    return new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0
    );
  }
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

function fmtRedact(addr) {
  return addr;
}

function progressBar(label) {
  let lastPct = -1;
  return (done, total) => {
    const pct = total ? Math.floor((done / total) * 100) : 100;
    if (pct !== lastPct) {
      lastPct = pct;
      process.stdout.write(`\r  ${label}: ${done}/${total} (${pct}%)   `);
      if (done >= total) process.stdout.write('\n');
    }
  };
}

// ---------- commands ----------
async function cmdList(args) {
  const db = openDB(args.flags.db || DEFAULT_DB, { copy: !!args.flags['copy-db'] });
  const convos = listConversations(db);
  db.close();
  const limit = Number(args.flags.limit || 40);
  console.log(`\n${convos.length} one-to-one conversations (top ${Math.min(limit, convos.length)} by message count):\n`);
  console.log('  ' + 'ADDRESS'.padEnd(26) + 'MSGS'.padStart(8) + '  ' + 'LAST'.padEnd(12) + 'SERVICE');
  console.log('  ' + '-'.repeat(60));
  for (const c of convos.slice(0, limit)) {
    const last = c.last ? c.last.toISOString().slice(0, 10) : '—';
    console.log('  ' + fmtRedact(c.addr).padEnd(26) + String(c.count).padStart(8) + '  ' + last.padEnd(12) + c.services);
  }
  console.log('\nExport with:  imsg export <address> [--name "Name"] [--from YYYY-MM-DD --to YYYY-MM-DD]');
}

function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function buildOptions(args) {
  return {
    dbPath: args.flags.db || DEFAULT_DB,
    identifier: args._[1],
    name: typeof args.flags.name === 'string' ? args.flags.name : null,
    useContacts: !args.flags['no-contacts'],
    from: parseDate(args.flags.from, false),
    to: parseDate(args.flags.to, true),
    copyDb: !!args.flags['copy-db'],
    gapMinutes: args.flags.gap ? Number(args.flags.gap) : 60,
    includeDeleted: !args.flags['no-deleted'],
  };
}

// Resolve the target and prepare the model, with a persistent per-conversation
// assets cache. Returns { model, identity, convDir, assetsDir } or exits.
async function prepare(args) {
  const identifier = args._[1];
  const opts = buildOptions(args);
  const outRoot = path.resolve(args.flags.out || 'out');
  const db = openDB(opts.dbPath, { copy: opts.copyDb });
  try {
    console.log(`\nResolving conversation for ${identifier} …`);
    const target = resolveTarget(db, identifier, { name: opts.name, useContacts: opts.useContacts });
    if (target.error === 'no-conversation') die(`No 1:1 conversation found for "${identifier}".`);
    const { identity, chats } = target;

    const slug = slugify(identity.hasContactName ? identity.name : identifier);
    const convDir = ensureDir(path.join(outRoot, slug));
    const assetsDir = ensureDir(path.join(convDir, 'assets')); // persistent transcode cache

    const built = await buildModel(db, {
      chats,
      identity,
      from: opts.from,
      to: opts.to,
      assetsDir,
      gapMinutes: opts.gapMinutes,
      includeDeleted: opts.includeDeleted,
      onProgress: progressBar('Transcoding attachments'),
    });
    if (built.error === 'no-messages') die(`No messages in the given range for "${identifier}".`);
    return { model: built.model, identity, convDir, assetsDir, from: opts.from, to: opts.to };
  } finally {
    db.close();
  }
}

async function cmdExport(args) {
  if (!args._[1]) return die('Usage: imsg export <address> [options]');
  const theme = args.flags.theme === 'light' ? 'light' : 'dark';
  const { model, identity, convDir, from, to } = await prepare(args);

  const totalMsgs = model.days.reduce((n, d) => n + d.items.filter((i) => i.type === 'bubble').length, 0);
  const rangeTag = from || to ? `range_${from ? iso(from) : 'start'}_${to ? iso(to) : 'end'}` : 'full';
  const inline = !!args.flags.inline;
  const htmlPath = path.join(convDir, `${rangeTag}.html`);
  const html = renderHtml(model, {
    theme,
    htmlDir: convDir,
    assetMode: inline ? 'inline' : 'relative',
    colWidth: 420,
    headerMode: 'sticky',
    title: identity.name,
  });
  fs.writeFileSync(htmlPath, html);
  console.log(`\n✓ HTML  ${path.relative(process.cwd(), htmlPath)}  (${totalMsgs} messages, ${model.days.length} days)`);

  const shots = args.flags.shots; // none|tall|pages|both
  if (shots && shots !== 'none') {
    await renderShots(model, { theme, dir: convDir, base: rangeTag, shots, args });
  }
  console.log('\nDone.');
}

async function cmdDays(args) {
  if (!args._[1]) return die('Usage: imsg days <address> [options]');
  const theme = args.flags.theme === 'light' ? 'light' : 'dark';
  const shots = args.flags.shots || 'both'; // days mode shoots by default
  const { model, identity, convDir } = await prepare(args);
  const daysDir = ensureDir(path.join(convDir, 'days'));

  const width = Number(args.flags.width || 390);
  const height = Number(args.flags.height || 844);
  const scale = Number(args.flags.scale || 3);

  console.log(`\nExporting ${model.days.length} day(s) to ${path.relative(process.cwd(), daysDir)} …`);
  const browser = shots !== 'none' ? await launchBrowser() : null;
  try {
    let idx = 0;
    for (const day of model.days) {
      idx++;
      const dayModel = { contact: model.contact, days: [day] };
      const dayDir = ensureDir(path.join(daysDir, day.dateKey));
      // viewable index.html (sticky header, relative assets)
      const indexHtml = renderHtml(dayModel, {
        theme,
        htmlDir: dayDir,
        assetMode: 'relative',
        colWidth: width,
        headerMode: 'sticky',
        title: `${identity.name} — ${day.dateKey}`,
      });
      fs.writeFileSync(path.join(dayDir, 'index.html'), indexHtml);

      const msgCount = day.items.filter((i) => i.type === 'bubble').length;
      process.stdout.write(`\r  [${idx}/${model.days.length}] ${day.dateKey}  (${msgCount} msgs)        `);

      if (browser) {
        if (shots === 'tall' || shots === 'both') {
          const tallHtml = renderHtml(dayModel, {
            theme,
            assetMode: 'absolute',
            colWidth: width,
            headerMode: 'static',
            title: day.dateKey,
          });
          const tp = writeTempHtml(tallHtml, 'imsg-tall');
          await captureTall(browser, tp, path.join(dayDir, 'full-day.png'), { width, scale });
          fs.rmSync(path.dirname(tp), { recursive: true, force: true });
        }
        if (shots === 'pages' || shots === 'both') {
          const pageHtml = renderHtml(dayModel, {
            theme,
            assetMode: 'absolute',
            colWidth: width,
            headerMode: 'fixed',
            title: day.dateKey,
          });
          const pp = writeTempHtml(pageHtml, 'imsg-page');
          await capturePages(browser, pp, dayDir, 'page', { width, height, scale });
          fs.rmSync(path.dirname(pp), { recursive: true, force: true });
        }
      }
    }
    process.stdout.write('\n');
  } finally {
    if (browser) await browser.close();
  }
  console.log(`\n✓ Per-day export complete: ${path.relative(process.cwd(), daysDir)}`);
}

async function cmdGraph(args) {
  const identifier = args._[1];
  if (!identifier) return die('Usage: imsg graph <address> [options]');
  const by = args.flags.by === 'month' ? 'month' : 'day';
  const chart = args.flags.chart === 'line' ? 'line' : 'bar';
  const theme = args.flags.theme === 'light' ? 'light' : 'dark';
  const opts = buildOptions(args);
  const outRoot = path.resolve(args.flags.out || 'out');

  const db = openDB(opts.dbPath, { copy: opts.copyDb });
  let identity, series;
  try {
    console.log(`\nResolving conversation for ${identifier} …`);
    const target = resolveTarget(db, identifier, { name: opts.name, useContacts: opts.useContacts });
    if (target.error === 'no-conversation') die(`No 1:1 conversation found for "${identifier}".`);
    identity = target.identity;
    // Graphs only need message metadata (date + direction), so we skip the
    // expensive attachment transcoding that `prepare` does.
    const rows = fetchMessages(
      db,
      target.chats.map((c) => c.rowid),
      { from: opts.from, to: opts.to }
    );
    if (!rows.length) die(`No messages in the given range for "${identifier}".`);
    // Build both resolutions so the page can toggle day/month client-side.
    series = { day: buildSeries(rows, { by: 'day' }), month: buildSeries(rows, { by: 'month' }) };
  } finally {
    db.close();
  }

  const slug = slugify(identity.hasContactName ? identity.name : identifier);
  const convDir = ensureDir(path.join(outRoot, slug));
  const htmlPath = path.join(convDir, `activity_${by}.html`);
  const html = renderGraphHtml(series, { title: identity.name, theme, by, chart });
  fs.writeFileSync(htmlPath, html);

  const t = (by === 'month' ? series.month : series.day).reduce(
    (acc, b) => ({ sent: acc.sent + b.sent, received: acc.received + b.received }),
    { sent: 0, received: 0 }
  );
  const buckets = (by === 'month' ? series.month : series.day).length;
  console.log(
    `\n✓ Graph  ${path.relative(process.cwd(), htmlPath)}  (${t.sent + t.received} messages: ${t.sent} sent, ${t.received} received over ${buckets} ${by === 'month' ? 'months' : 'days'})`
  );
  console.log('  Open it in a browser; toggle per-day/per-month and bars/line, hover for exact counts.');
}

// Render whole-range screenshots for the `export` command.
async function renderShots(model, { theme, dir, base, shots, args }) {
  const width = Number(args.flags.width || 390);
  const height = Number(args.flags.height || 844);
  const scale = Number(args.flags.scale || 3);
  const browser = await launchBrowser();
  try {
    if (shots === 'tall' || shots === 'both') {
      const tallHtml = renderHtml(model, { theme, assetMode: 'absolute', colWidth: width, headerMode: 'static' });
      const tp = writeTempHtml(tallHtml, 'imsg-tall');
      await captureTall(browser, tp, path.join(dir, `${base}.png`), { width, scale });
      fs.rmSync(path.dirname(tp), { recursive: true, force: true });
      console.log(`✓ Tall screenshot  ${base}.png`);
    }
    if (shots === 'pages' || shots === 'both') {
      const pagesDir = ensureDir(path.join(dir, `${base}_pages`));
      const pageHtml = renderHtml(model, { theme, assetMode: 'absolute', colWidth: width, headerMode: 'fixed' });
      const pp = writeTempHtml(pageHtml, 'imsg-page');
      const written = await capturePages(browser, pp, pagesDir, 'page', { width, height, scale });
      fs.rmSync(path.dirname(pp), { recursive: true, force: true });
      console.log(`✓ ${written.length} phone-screen pages  ${path.basename(pagesDir)}/`);
    }
  } finally {
    await browser.close();
  }
}

function iso(d) {
  return d.toISOString().slice(0, 10);
}
function die(msg) {
  console.error('\n' + msg);
  process.exit(1);
}

function usage() {
  console.log(`
imsg — export iMessage conversations to a faithful iMessage-UI render

Commands:
  list                          List your 1:1 conversations (address, count, last date)
  export <address> [options]    Export a single self-contained HTML for the whole history
                                or a date range
  days   <address> [options]    Export every date as its own folder (index.html + screenshots)
  graph  <address> [options]    Export an interactive HTML chart of messages sent/received
                                per day or per month (hover bars/points for exact counts)

Common options:
  --name "Display Name"   Override the contact name in the header
  --no-contacts           Don't look up names in macOS Contacts
  --theme dark|light      Theme (default: dark)
  --from YYYY-MM-DD        Start date (inclusive)
  --to   YYYY-MM-DD        End date (inclusive)
  --out  <dir>            Output directory (default: ./out)
  --db   <path>           Path to chat.db (default: ~/Library/Messages/chat.db)
  --copy-db               Copy chat.db before reading (use if Messages has it locked)
  --no-deleted            Don't render messages from "Recently Deleted" (still
                          used to resolve replies to deleted messages)

export options:
  --shots none|tall|pages|both   Also capture screenshots of the whole range
  --inline                       Embed images as base64 (fully self-contained file)

graph options:
  --by day|month     Initial bucket size (default day; toggle in-page anytime)
  --chart bar|line   Initial chart type (default bar; toggle in-page anytime)

days/shots options:
  --width <px>   Phone logical width (default 390)
  --height <px>  Phone logical height for paginated screens (default 844)
  --scale <n>    Device scale factor / retina (default 3)

Examples (set CONTACT to a phone number or email address first):
  imsg list
  imsg export "$CONTACT" --name "Example"
  imsg export "$CONTACT" --from 2026-05-01 --to 2026-06-15 --shots both
  imsg days   "$CONTACT" --from 2026-06-01 --to 2026-06-15
  imsg graph  "$CONTACT" --by month
  imsg graph  "$CONTACT" --by day --chart line --from 2026-01-01
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    if (cmd === 'list') await cmdList(args);
    else if (cmd === 'export') await cmdExport(args);
    else if (cmd === 'days') await cmdDays(args);
    else if (cmd === 'graph') await cmdGraph(args);
    else usage();
  } catch (e) {
    console.error('\nError:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
}

main();
