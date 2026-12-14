// Resolve and transcode message attachments into web-renderable assets.
//  - HEIC/HEIF/TIFF/BMP images -> JPEG (and downscaled) via `sips`
//  - already-web images (jpeg/png/gif/webp) -> copied (downscaled if large)
//  - videos -> a poster frame via `ffmpeg` (falls back to `qlmanage`)
//  - other files -> copied so the chip can link to them
// Converted files live in a shared assets dir and are cached by attachment guid.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

// Run a transcode tool with a hard timeout + SIGKILL so a single bad file
// (notably `qlmanage`, which can hang indefinitely) can never block the export.
function run(cmd, args, { timeout = 20000, ...opts } = {}) {
  return execFileP(cmd, args, { timeout, killSignal: 'SIGKILL', ...opts });
}

function expandHome(p) {
  if (!p) return p;
  if (p.startsWith('~')) return path.join(os.homedir(), p.slice(1));
  return p;
}

export function formatBytes(n) {
  if (!n || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function extOf(att) {
  const name = att.transfer_name || att.filename || '';
  const e = path.extname(name).toLowerCase().replace('.', '');
  return e;
}

function isWebImageExt(e) {
  return ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(e);
}
// Audio formats browsers can play directly (no transcode needed).
function isWebAudioExt(e) {
  return ['m4a', 'mp3', 'aac', 'wav', 'oga', 'ogg', 'opus'].includes(e);
}
function needsConvertExt(e, mime) {
  if (['heic', 'heif', 'tif', 'tiff', 'bmp'].includes(e)) return true;
  if ((mime || '').includes('heic') || (mime || '').includes('heif') || (mime || '').includes('tiff')) return true;
  return false;
}

function classify(att) {
  const mime = (att.mime_type || '').toLowerCase();
  const uti = (att.uti || '').toLowerCase();
  const e = extOf(att);
  if (att.is_sticker) return 'sticker';
  if (mime.startsWith('image/') || uti.includes('image') || isWebImageExt(e) || needsConvertExt(e, mime))
    return 'image';
  if (mime.startsWith('video/') || uti.includes('movie') || uti.includes('video') || ['mov', 'mp4', 'm4v', '3gp'].includes(e))
    return 'video';
  if (mime.startsWith('audio/') || uti.includes('audio') || ['caf', 'm4a', 'amr', 'wav', 'mp3', 'aac'].includes(e))
    return 'audio';
  if (uti.includes('vcard') || e === 'vcf' || mime.includes('vcard')) return 'contact';
  if (uti.includes('location') || ['vlocation', 'loc'].includes(e) || mime.includes('location')) return 'location';
  return 'file';
}

// Sniff real content type from the first bytes (Messages stores link-preview
// images with an opaque dynamic UTI + .pluginPayloadAttachment extension).
function sniffKind(src) {
  let fd;
  try {
    fd = fs.openSync(src, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image'; // jpeg
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image'; // png
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image'; // gif
    if (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a) return 'image'; // tiff LE
    if (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00) return 'image'; // tiff BE
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image';
    if (buf.toString('latin1', 4, 8) === 'ftyp') {
      const brand = buf.toString('latin1', 8, 12);
      if (/heic|heif|mif1|hevc|msf1/.test(brand)) return 'image';
      return 'video'; // mp4/mov/m4v
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Deterministic, varied-looking waveform from a guid (fallback when ffmpeg is
// unavailable). A small LCG seeded by the guid keeps it stable across runs.
function pseudoWaveform(guid, bars = 44) {
  let seed = 0;
  const s = String(guid || 'audio');
  for (let i = 0; i < s.length; i++) seed = (seed * 31 + s.charCodeAt(i)) >>> 0;
  const out = [];
  for (let i = 0; i < bars; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const r = (seed >>> 8) / 0xffffff; // 0..1
    // Bias toward mid heights with an occasional tall bar, like speech.
    out.push(Math.round((0.25 + 0.7 * r) * 100));
  }
  return out;
}

async function imageDims(file) {
  try {
    const { stdout } = await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { timeout: 10000 });
    const w = /pixelWidth:\s*(\d+)/.exec(stdout);
    const h = /pixelHeight:\s*(\d+)/.exec(stdout);
    if (w && h) return { width: Number(w[1]), height: Number(h[1]) };
  } catch {
    /* ignore */
  }
  return {};
}

export class AssetManager {
  /**
   * @param {string} assetsDir absolute dir for converted assets
   * @param {{maxImage?:number, copyOriginals?:boolean}} opts
   */
  constructor(assetsDir, opts = {}) {
    this.dir = assetsDir;
    this.maxImage = opts.maxImage ?? 1600;
    this.copyOriginals = opts.copyOriginals ?? true;
    this.cache = new Map(); // guid -> asset
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _out(name) {
    return path.join(this.dir, name);
  }

  async _convertImage(src, guid, e, mime) {
    // Preserve transparency-capable formats as PNG; convert HEIC/TIFF/etc to JPEG.
    const outExt = needsConvertExt(e, mime) ? 'jpg' : isWebImageExt(e) ? e : 'jpg';
    const outName = `${guid}.${outExt}`;
    const outPath = this._out(outName);
    if (fs.existsSync(outPath)) {
      const dims = await imageDims(outPath);
      return { file: outPath, name: outName, ...dims };
    }
    // GIFs: keep as-is to preserve animation.
    if (e === 'gif') {
      fs.copyFileSync(src, outPath);
      const dims = await imageDims(outPath);
      return { file: outPath, name: outName, ...dims };
    }
    const fmt = outExt === 'png' ? 'png' : 'jpeg';
    try {
      await run('sips', ['-s', 'format', fmt, '-Z', String(this.maxImage), src, '--out', outPath], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30000,
      });
    } catch {
      try {
        fs.copyFileSync(src, outPath); // last resort: copy original bytes
      } catch {
        return null;
      }
    }
    const dims = await imageDims(outPath);
    return { file: outPath, name: outName, ...dims };
  }

  async _videoPoster(src, guid) {
    const outName = `${guid}.poster.jpg`;
    const outPath = this._out(outName);
    if (fs.existsSync(outPath)) {
      const dims = await imageDims(outPath);
      return { file: outPath, name: outName, ...dims };
    }
    // Try ffmpeg first (a frame ~1s in), then qlmanage.
    try {
      await run('ffmpeg', ['-y', '-ss', '0.6', '-i', src, '-frames:v', '1', '-vf', `scale='min(${this.maxImage},iw)':-2`, outPath], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 20000,
      });
      if (fs.existsSync(outPath)) {
        const dims = await imageDims(outPath);
        return { file: outPath, name: outName, ...dims };
      }
    } catch {
      /* fall through */
    }
    try {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imsg-ql-'));
      await run('qlmanage', ['-t', '-s', String(this.maxImage), '-o', tmp, src], { timeout: 12000 });
      const produced = fs.readdirSync(tmp).find((f) => f.endsWith('.png'));
      if (produced) {
        fs.copyFileSync(path.join(tmp, produced), outPath.replace(/\.jpg$/, '.png'));
        const p = outPath.replace(/\.jpg$/, '.png');
        const dims = await imageDims(p);
        return { file: p, name: path.basename(p), ...dims };
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  async _videoDuration(src) {
    try {
      const { stdout } = await run('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', src,
      ], { timeout: 8000 });
      const s = parseFloat(stdout.trim());
      if (s > 0) return s;
    } catch {
      /* ignore */
    }
    return null;
  }

  async _audioDuration(src) {
    // afinfo ships with macOS; ffprobe is the fallback.
    try {
      const { stdout } = await run('afinfo', [src], { timeout: 8000 });
      const m = /estimated duration:\s*([\d.]+)\s*sec/i.exec(stdout);
      if (m) {
        const s = parseFloat(m[1]);
        if (s > 0) return s;
      }
    } catch {
      /* ignore */
    }
    try {
      const { stdout } = await run('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', src,
      ], { timeout: 8000 });
      const s = parseFloat(stdout.trim());
      if (s > 0) return s;
    } catch {
      /* ignore */
    }
    return null;
  }

  // A compact amplitude waveform (array of ints 0..100) for the iMessage-style
  // voice-message bars. Real peaks via ffmpeg; a deterministic pseudo-waveform
  // (seeded by guid, so it's stable and varied per message) if ffmpeg is absent.
  async _waveform(src, guid, bars = 44) {
    try {
      const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', src, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], {
        timeout: 20000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'buffer',
      });
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
      const samples = Math.floor(buf.length / 2);
      if (samples >= bars) {
        const per = Math.floor(samples / bars);
        const peaks = [];
        for (let i = 0; i < bars; i++) {
          let mx = 0;
          const base = i * per;
          for (let j = 0; j < per; j++) {
            const v = Math.abs(buf.readInt16LE((base + j) * 2));
            if (v > mx) mx = v;
          }
          peaks.push(mx);
        }
        const max = Math.max(...peaks, 1);
        // Light gamma so quiet passages stay visible (matches Apple's look).
        return peaks.map((p) => Math.round(Math.pow(p / max, 0.7) * 100));
      }
    } catch {
      /* fall through to deterministic */
    }
    return pseudoWaveform(guid, bars);
  }

  async _audio(src, guid, e) {
    const playable = isWebAudioExt(e);
    const outName = playable ? `${guid}.${e}` : `${guid}.m4a`;
    const outPath = this._out(outName);
    if (!fs.existsSync(outPath)) {
      if (playable) {
        try {
          fs.copyFileSync(src, outPath);
        } catch {
          return null;
        }
      } else {
        // Transcode .caf (and any other non-web audio) to AAC/.m4a so browsers
        // can play it. afconvert is built into macOS; ffmpeg is the fallback.
        let ok = false;
        try {
          await run('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '96000', src, outPath], { timeout: 30000 });
          ok = fs.existsSync(outPath);
        } catch {
          /* try ffmpeg */
        }
        if (!ok) {
          try {
            await run('ffmpeg', ['-y', '-i', src, '-c:a', 'aac', '-b:a', '96k', outPath], {
              timeout: 30000,
              maxBuffer: 16 * 1024 * 1024,
            });
            ok = fs.existsSync(outPath);
          } catch {
            /* ignore */
          }
        }
        if (!ok) return null;
      }
    }
    const duration = await this._audioDuration(outPath);
    const waveform = await this._waveform(outPath, guid);
    return { file: outPath, name: outName, duration, waveform };
  }

  _copyOriginal(src, guid, e) {
    const outName = `${guid}.orig${e ? '.' + e : ''}`;
    const outPath = this._out(outName);
    if (!fs.existsSync(outPath)) {
      try {
        fs.copyFileSync(src, outPath);
      } catch {
        return null;
      }
    }
    return { file: outPath, name: outName };
  }

  async prepare(att) {
    if (this.cache.has(att.guid)) return this.cache.get(att.guid);
    let kind = classify(att);
    const src = expandHome(att.filename);
    const e = extOf(att);
    // When the type is opaque (e.g. link-preview .pluginPayloadAttachment), sniff
    // the file's magic bytes to recover image/video.
    if ((kind === 'file' || kind === 'image') && src && fs.existsSync(src)) {
      const sniffed = sniffKind(src);
      if (sniffed) kind = sniffed;
    }
    const filename = att.transfer_name || (src ? path.basename(src) : 'attachment');
    const sizeLabel = formatBytes(att.total_bytes);
    const base = { kind, filename, sizeLabel, ext: e };

    let asset;
    if (!src || !fs.existsSync(src)) {
      asset = { ...base, missing: true };
    } else if (kind === 'image' || kind === 'sticker') {
      const r = await this._convertImage(src, att.guid, e, att.mime_type);
      asset = r ? { ...base, file: r.file, width: r.width, height: r.height } : { ...base, missing: true };
    } else if (kind === 'video') {
      const poster = await this._videoPoster(src, att.guid);
      const duration = await this._videoDuration(src);
      const copy = this.copyOriginals ? this._copyOriginal(src, att.guid, e) : null;
      asset = {
        ...base,
        poster: poster ? poster.file : null,
        width: poster?.width,
        height: poster?.height,
        duration,
        file: copy ? copy.file : null,
      };
    } else if (kind === 'audio') {
      const r = await this._audio(src, att.guid, e);
      asset = r
        ? { ...base, file: r.file, duration: r.duration, waveform: r.waveform }
        : { ...base, missing: true };
    } else {
      // Don't copy opaque plugin internals (e.g. non-image .pluginPayloadAttachment);
      // they're never rendered as their own chip.
      const isInternal = e === 'pluginpayloadattachment';
      const copy = this.copyOriginals && !isInternal ? this._copyOriginal(src, att.guid, e) : null;
      asset = { ...base, kind, file: copy ? copy.file : null };
    }
    asset.kind = kind;
    this.cache.set(att.guid, asset);
    return asset;
  }
}

/** Prepare all attachments referenced by the model, with bounded concurrency. */
export async function prepareAllAttachments(attachmentsByMsg, assetsDir, opts = {}) {
  const mgr = new AssetManager(assetsDir, opts);
  const all = [];
  for (const list of attachmentsByMsg.values()) for (const a of list) all.push(a);

  const CONCURRENCY = Math.max(2, (os.availableParallelism?.() || 4) - 1);
  let idx = 0;
  let done = 0;
  const onProgress = opts.onProgress;
  async function worker() {
    while (idx < all.length) {
      const a = all[idx++];
      await mgr.prepare(a);
      done++;
      if (onProgress && done % 25 === 0) onProgress(done, all.length);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (onProgress) onProgress(all.length, all.length);
  return mgr;
}
