// Resolve a display name (and photo, if present) from the macOS Contacts
// (AddressBook) databases, matching by phone number or email. Contacts are
// spread across several iCloud "source" databases, so we search all of them.
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { normalizeId } from './db.js';

const SOURCES_DIR = path.join(os.homedir(), 'Library/Application Support/AddressBook/Sources');

export function findContactDBs() {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(SOURCES_DIR);
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(SOURCES_DIR, e, 'AddressBook-v22.abcddb');
    if (fs.existsSync(p)) out.push(p);
  }
  // Also the top-level (non-source) DB, if it exists.
  const top = path.join(os.homedir(), 'Library/Application Support/AddressBook/AddressBook-v22.abcddb');
  if (fs.existsSync(top)) out.push(top);
  return out;
}

// AddressBook stores contact images with a leading version byte (and the
// "thumbnail" field is sometimes a reference token, not pixels). Locate the
// real image by scanning the first few bytes for a known magic signature.
function extractContactImage(blob) {
  if (!blob || !blob.length) return null;
  const b = Buffer.from(blob);
  const max = Math.min(16, b.length - 4);
  for (let off = 0; off <= max; off++) {
    if (b[off] === 0xff && b[off + 1] === 0xd8 && b[off + 2] === 0xff) return { buf: b.subarray(off), mime: 'image/jpeg' };
    if (b[off] === 0x89 && b[off + 1] === 0x50 && b[off + 2] === 0x4e && b[off + 3] === 0x47)
      return { buf: b.subarray(off), mime: 'image/png' };
    if (b[off] === 0x47 && b[off + 1] === 0x49 && b[off + 2] === 0x46) return { buf: b.subarray(off), mime: 'image/gif' };
    if (b.toString('latin1', off + 4, off + 8) === 'ftyp') return { buf: b.subarray(off), mime: 'image/heic' };
  }
  return null;
}

// Convert/downscale a contact image buffer to a small JPEG data URI via sips.
// HEIC is converted (browsers can't render it); web formats are just resized.
function imageToDataUri(img) {
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imsg-pp-'));
    const inP = path.join(tmp, 'in');
    const outP = path.join(tmp, 'out.jpg');
    fs.writeFileSync(inP, img.buf);
    execFileSync('sips', ['-s', 'format', 'jpeg', '-Z', '200', inP, '--out', outP], {
      stdio: 'ignore',
      timeout: 10000,
    });
    const out = fs.readFileSync(outP);
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch {
    // Fall back to the raw bytes if sips fails and the format is web-renderable.
    if (img.mime !== 'image/heic') return `data:${img.mime};base64,${img.buf.toString('base64')}`;
    return null;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function recordName(r) {
  const nick = (r.ZNICKNAME || '').trim();
  if (nick) return nick;
  const parts = [r.ZFIRSTNAME, r.ZMIDDLENAME, r.ZLASTNAME].map((s) => (s || '').trim()).filter(Boolean);
  if (parts.length) return parts.join(' ');
  const org = (r.ZORGANIZATION || '').trim();
  if (org) return org;
  return null;
}

function scoreRecord(r) {
  // Prefer records that actually have a name and/or a photo.
  let s = 0;
  if (recordName(r)) s += 2;
  if (r.ZTHUMBNAILIMAGEDATA || r.ZIMAGEDATA) s += 1;
  return s;
}

const RECORD_COLS =
  'r.ZFIRSTNAME, r.ZMIDDLENAME, r.ZLASTNAME, r.ZNICKNAME, r.ZORGANIZATION, r.ZTHUMBNAILIMAGEDATA, r.ZIMAGEDATA';

/**
 * Look up a contact by any of the given identifiers (phones/emails).
 * Returns { name, photoDataUri } or null.
 */
export function lookupContact(identifiers) {
  const norms = identifiers.map(normalizeId).filter(Boolean);
  const phoneKeys = new Set(norms.filter((n) => n.kind === 'phone').map((n) => n.key));
  const last4 = new Set([...phoneKeys].map((k) => k.slice(-4)));
  const emailKeys = new Set(norms.filter((n) => n.kind === 'email').map((n) => n.key));

  let best = null;
  let bestScore = -1;

  for (const dbPath of findContactDBs()) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch {
      continue;
    }
    try {
      const candidates = [];
      if (last4.size) {
        const ph = `(${[...last4].map(() => '?').join(',')})`;
        let rows = [];
        try {
          rows = db
            .prepare(
              `SELECT ${RECORD_COLS}, p.ZFULLNUMBER AS num
               FROM ZABCDPHONENUMBER p JOIN ZABCDRECORD r ON p.ZOWNER = r.Z_PK
               WHERE p.ZLASTFOURDIGITS IN ${ph}`
            )
            .all(...[...last4]);
        } catch {
          rows = [];
        }
        for (const r of rows) {
          const n = normalizeId(r.num);
          if (n && phoneKeys.has(n.key)) candidates.push(r);
        }
      }
      if (emailKeys.size) {
        const em = `(${[...emailKeys].map(() => '?').join(',')})`;
        let rows = [];
        try {
          rows = db
            .prepare(
              `SELECT ${RECORD_COLS}
               FROM ZABCDEMAILADDRESS e JOIN ZABCDRECORD r ON e.ZOWNER = r.Z_PK
               WHERE lower(e.ZADDRESS) IN ${em} OR lower(e.ZADDRESSNORMALIZED) IN ${em}`
            )
            .all(...[...emailKeys], ...[...emailKeys]);
        } catch {
          rows = [];
        }
        candidates.push(...rows);
      }
      for (const r of candidates) {
        const sc = scoreRecord(r);
        if (sc > bestScore) {
          bestScore = sc;
          best = r;
        }
      }
    } finally {
      db.close();
    }
    if (best && bestScore >= 3) break; // name + photo: good enough
  }

  if (!best) return null;
  const name = recordName(best);
  // Prefer the full image (the thumbnail field is often a reference token, not
  // pixels); validate + strip the leading version byte, then downscale.
  const img = extractContactImage(best.ZIMAGEDATA) || extractContactImage(best.ZTHUMBNAILIMAGEDATA);
  const photoDataUri = img ? imageToDataUri(img) : null;
  return { name, photoDataUri };
}

/** Build a 1–2 character monogram from a name (e.g. "Top Lawyer" -> "TL"). */
export function monogram(name) {
  if (!name) return '#';
  const cleaned = name.trim();
  // If it's a phone number / email, use a generic glyph.
  if (/^[+\d().\s-]+$/.test(cleaned)) return '#';
  if (cleaned.includes('@')) return cleaned[0].toUpperCase();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  return cleaned.slice(0, 2).toUpperCase();
}

/** Pretty-print a phone/email for display when no contact name is found. */
export function prettyIdentifier(raw) {
  const s = String(raw || '').trim();
  if (s.includes('@')) return s;
  const digits = s.replace(/[^\d]/g, '');
  if (digits.length === 11 && digits[0] === '1') {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return s;
}

/**
 * Resolve the conversation partner's display identity.
 * @param {string[]} identifiers - addresses for this contact (phones/emails)
 * @param {{nameOverride?: string, useContacts?: boolean}} opts
 */
export function resolveIdentity(identifiers, { nameOverride = null, useContacts = true } = {}) {
  let name = null;
  let photoDataUri = null;
  if (nameOverride) {
    name = nameOverride;
  } else if (useContacts) {
    const c = lookupContact(identifiers);
    if (c) {
      name = c.name;
      photoDataUri = c.photoDataUri;
    }
  }
  const primary = identifiers[0];
  const displayName = name || prettyIdentifier(primary);
  return {
    name: displayName,
    hasContactName: Boolean(name),
    photoDataUri,
    monogram: monogram(name || primary),
  };
}
