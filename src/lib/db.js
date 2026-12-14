// Read-only access to the macOS Messages database (chat.db).
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const DEFAULT_DB = path.join(os.homedir(), 'Library/Messages/chat.db');
const MAC_EPOCH_OFFSET = 978307200; // seconds between 1970-01-01 and 2001-01-01

/** Convert a Messages `date` value (ns or s since 2001) to a JS Date. */
export function macAbsToDate(v) {
  if (v == null || v === 0) return null;
  const n = Number(v);
  const seconds = n > 1e12 ? n / 1e9 : n; // modern = nanoseconds, legacy = seconds
  return new Date((seconds + MAC_EPOCH_OFFSET) * 1000);
}

/** Convert a JS Date to a Messages `date` ns value (modern format), as BigInt for safe binding. */
export function dateToMacNs(d) {
  return BigInt(Math.round((d.getTime() / 1000 - MAC_EPOCH_OFFSET) * 1e9));
}

export function openDB(dbPath = DEFAULT_DB, { copy = false } = {}) {
  let target = dbPath;
  if (copy) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imsg-'));
    target = path.join(tmp, 'chat.db');
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, target + suffix);
    }
  }
  return new DatabaseSync(target, { readOnly: true });
}

/** Normalize a phone/email into a comparison key. */
export function normalizeId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.includes('@')) return { kind: 'email', key: s.toLowerCase(), display: s };
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return { kind: 'other', key: s.toLowerCase(), display: s };
  // Match on the last 10 digits (US-centric) so +1AAA…, 1AAA…, AAA… all unify.
  const key = digits.length >= 10 ? digits.slice(-10) : digits;
  return { kind: 'phone', key, digits, display: s };
}

function placeholders(n) {
  return Array.from({ length: n }, () => '?').join(',');
}

/** Return all handle rows whose address matches any of the given identifiers. */
export function matchHandles(db, identifiers) {
  const wanted = new Set();
  for (const id of identifiers) {
    const norm = normalizeId(id);
    if (norm) wanted.add(norm.key);
  }
  const rows = db.prepare('SELECT ROWID as rowid, id, service FROM handle').all();
  const matched = [];
  for (const r of rows) {
    const norm = normalizeId(r.id);
    if (norm && wanted.has(norm.key)) matched.push(r);
  }
  return matched;
}

/** Find the 1:1 chats that include any of the given handle rowids. */
export function findDirectChats(db, handleRowids) {
  if (!handleRowids.length) return [];
  const rows = db
    .prepare(
      `SELECT DISTINCT c.ROWID as rowid, c.chat_identifier, c.display_name, c.style, c.service_name
       FROM chat c
       JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
       WHERE chj.handle_id IN (${placeholders(handleRowids.length)})
         AND c.style = 45`
    )
    .all(...handleRowids);
  return rows;
}

const MESSAGE_COLUMNS = `
  m.ROWID            AS rowid,
  m.guid             AS guid,
  m.text             AS text,
  m.subject          AS subject,
  m.attributedBody   AS attributedBody,
  CAST(m.date AS REAL)           AS date,
  CAST(m.date_read AS REAL)      AS date_read,
  CAST(m.date_delivered AS REAL) AS date_delivered,
  CAST(m.date_edited AS REAL)    AS date_edited,
  CAST(m.date_retracted AS REAL) AS date_retracted,
  m.is_from_me       AS is_from_me,
  m.handle_id        AS handle_id,
  h.id               AS handle_addr,
  m.item_type        AS item_type,
  m.group_action_type AS group_action_type,
  m.associated_message_guid  AS associated_message_guid,
  m.associated_message_type  AS associated_message_type,
  m.associated_message_emoji AS associated_message_emoji,
  m.balloon_bundle_id        AS balloon_bundle_id,
  m.payload_data             AS payload_data,
  m.expressive_send_style_id AS expressive_send_style_id,
  m.thread_originator_guid   AS thread_originator_guid,
  m.thread_originator_part   AS thread_originator_part,
  m.is_audio_message         AS is_audio_message,
  m.is_played                AS is_played,
  m.expire_state             AS expire_state,
  m.cache_has_attachments    AS cache_has_attachments,
  m.message_summary_info     AS message_summary_info,
  m.service          AS service,
  m.is_delivered     AS is_delivered,
  m.is_sent          AS is_sent,
  m.is_read          AS is_read,
  m.is_from_me       AS from_me`;

/**
 * Fetch all messages across the given chats, optionally bounded by a [from,to]
 * date range (JS Dates). Returns rows ordered chronologically.
 */
export function fetchMessages(db, chatRowids, { from = null, to = null } = {}) {
  if (!chatRowids.length) return [];
  const conds = [`cmj.chat_id IN (${placeholders(chatRowids.length)})`];
  const params = [...chatRowids];
  if (from) {
    conds.push('m.date >= ?');
    params.push(dateToMacNs(from));
  }
  if (to) {
    conds.push('m.date <= ?');
    params.push(dateToMacNs(to));
  }
  const rows = db
    .prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM chat_message_join cmj
       JOIN message m ON m.ROWID = cmj.message_id
       LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE ${conds.join(' AND ')}
       GROUP BY m.ROWID
       ORDER BY m.date ASC, m.ROWID ASC`
    )
    .all(...params);
  return rows;
}

/**
 * Fetch messages that were deleted from the conversation but still live in the
 * "Recently Deleted" store (chat_recoverable_message_join). These are no longer
 * in chat_message_join, so the normal fetch misses them. We use them both to
 * resolve replies whose original was deleted and (optionally) to render the
 * deleted messages themselves. `delete_date` is attached as `delete_date`.
 */
export function fetchRecoverableMessages(db, chatRowids, { from = null, to = null } = {}) {
  if (!chatRowids.length) return [];
  // Older databases may not have this table; fail soft.
  try {
    const has = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_recoverable_message_join'")
      .get();
    if (!has) return [];
  } catch {
    return [];
  }
  const conds = [`crmj.chat_id IN (${placeholders(chatRowids.length)})`];
  const params = [...chatRowids];
  if (from) {
    conds.push('m.date >= ?');
    params.push(dateToMacNs(from));
  }
  if (to) {
    conds.push('m.date <= ?');
    params.push(dateToMacNs(to));
  }
  try {
    return db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS},
                CAST(crmj.delete_date AS REAL) AS delete_date
         FROM chat_recoverable_message_join crmj
         JOIN message m ON m.ROWID = crmj.message_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE ${conds.join(' AND ')}
         GROUP BY m.ROWID
         ORDER BY m.date ASC, m.ROWID ASC`
      )
      .all(...params);
  } catch {
    return [];
  }
}

/** Fetch attachments for the given message rowids, grouped by message. */
export function fetchAttachments(db, messageRowids) {
  const map = new Map();
  if (!messageRowids.length) return map;
  // Chunk IN() to stay well under SQLite's variable limit.
  const CHUNK = 800;
  for (let i = 0; i < messageRowids.length; i += CHUNK) {
    const slice = messageRowids.slice(i, i + CHUNK);
    const rows = db
      .prepare(
        `SELECT maj.message_id AS message_id,
                a.ROWID        AS rowid,
                a.guid         AS guid,
                a.filename     AS filename,
                a.mime_type    AS mime_type,
                a.uti          AS uti,
                a.transfer_name AS transfer_name,
                a.total_bytes  AS total_bytes,
                a.is_sticker   AS is_sticker,
                a.hide_attachment AS hide_attachment
         FROM message_attachment_join maj
         JOIN attachment a ON a.ROWID = maj.attachment_id
         WHERE maj.message_id IN (${placeholders(slice.length)})
         ORDER BY maj.message_id, maj.ROWID`
      )
      .all(...slice);
    for (const r of rows) {
      if (!map.has(r.message_id)) map.set(r.message_id, []);
      map.get(r.message_id).push(r);
    }
  }
  return map;
}

/** Resolve a conversation by one or more identifiers (phone/email). */
export function resolveConversation(db, identifiers) {
  const handles = matchHandles(db, identifiers);
  const chats = findDirectChats(
    db,
    handles.map((h) => h.rowid)
  );
  return { handles, chats };
}

/** List all 1:1 conversations with message counts (for the `list` command). */
export function listConversations(db) {
  const rows = db
    .prepare(
      `SELECT h.id AS addr, h.service AS service,
              COUNT(cmj.message_id) AS cnt,
              CAST(MAX(cmj.message_date) AS REAL) AS last_date,
              CAST(MIN(cmj.message_date) AS REAL) AS first_date
       FROM chat c
       JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
       JOIN handle h ON h.ROWID = chj.handle_id
       LEFT JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
       WHERE c.style = 45
       GROUP BY c.ROWID`
    )
    .all();
  // Aggregate multiple chats (SMS + iMessage) for the same normalized address.
  const agg = new Map();
  for (const r of rows) {
    const norm = normalizeId(r.addr);
    const key = norm ? norm.key : r.addr;
    const cur = agg.get(key) || {
      key,
      addr: r.addr,
      services: new Set(),
      cnt: 0,
      last: 0,
      first: Number.MAX_SAFE_INTEGER,
    };
    cur.cnt += r.cnt;
    if (r.service) cur.services.add(r.service);
    if (r.last_date && r.last_date > cur.last) cur.last = r.last_date;
    if (r.first_date && r.first_date < cur.first) cur.first = r.first_date;
    agg.set(key, cur);
  }
  return [...agg.values()]
    .map((c) => ({
      addr: c.addr,
      services: [...c.services].join('/'),
      count: c.cnt,
      last: macAbsToDate(c.last),
      first: c.first === Number.MAX_SAFE_INTEGER ? null : macAbsToDate(c.first),
    }))
    .sort((a, b) => b.count - a.count);
}
