// Turn raw Messages rows into a render-ready timeline that mirrors how the
// Messages app structures a conversation: day sections, time separators,
// sender-grouped bubble runs, reactions, replies, and ordered message parts.
import { macAbsToDate } from './db.js';
import { parseAttributedBody } from './typedstream.js';
import { parseEditVersions, parseAppPayload } from './balloons.js';

const OBJ_REPLACEMENT = '￼'; // attachment placeholder character

// Friendly names for iMessage send effects (bubble + screen effects).
const EFFECT_NAMES = {
  'com.apple.MobileSMS.expressivesend.impact': 'Slam',
  'com.apple.MobileSMS.expressivesend.loud': 'Loud',
  'com.apple.MobileSMS.expressivesend.gentle': 'Gentle',
  'com.apple.MobileSMS.expressivesend.invisibleink': 'Invisible Ink',
  'com.apple.messages.effect.CKHappyBirthdayEffect': 'Celebration',
  'com.apple.messages.effect.CKConfettiEffect': 'Confetti',
  'com.apple.messages.effect.CKHeartEffect': 'Love',
  'com.apple.messages.effect.CKLasersEffect': 'Lasers',
  'com.apple.messages.effect.CKFireworksEffect': 'Fireworks',
  'com.apple.messages.effect.CKSparklesEffect': 'Spotlight',
  'com.apple.messages.effect.CKShootingStarEffect': 'Shooting Star',
  'com.apple.messages.effect.CKEchoEffect': 'Echo',
  'com.apple.messages.effect.CKSpotlightEffect': 'Spotlight',
};
function effectName(id) {
  if (!id) return null;
  if (EFFECT_NAMES[id]) return EFFECT_NAMES[id];
  // Fallback: derive a readable name from a "...CKSomethingEffect" id.
  const m = /CK([A-Za-z]+?)Effect$/.exec(id) || /expressivesend\.([a-z]+)$/.exec(id);
  if (m) return m[1].replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^\w/, (c) => c.toUpperCase());
  return null;
}

// Tapback (reaction) type codes.
const REACTION_TYPES = {
  2000: { kind: 'love', glyph: '❤' },
  2001: { kind: 'like', glyph: '👍' },
  2002: { kind: 'dislike', glyph: '👎' },
  2003: { kind: 'laugh', glyph: 'HA\nHA' },
  2004: { kind: 'emphasize', glyph: '‼' },
  2005: { kind: 'question', glyph: '?' },
};
const REACTION_ADD_MIN = 2000;
const REACTION_ADD_MAX = 2007;
const REACTION_REMOVE_MIN = 3000;
const REACTION_REMOVE_MAX = 3007;

/** Decode a message's plaintext (prefer `text`, fall back to attributedBody). */
export function decodeMessageText(row) {
  if (row.text != null && row.text !== '') return row.text;
  if (row.attributedBody) {
    const parsed = parseAttributedBody(Buffer.from(row.attributedBody));
    if (parsed && parsed.text) return parsed.text;
  }
  return '';
}

/** An MMS/iMessage subject line (bold first line), if present (else ''). */
export function decodeSubject(row) {
  return row.subject != null && row.subject !== '' ? String(row.subject).trim() : '';
}

/**
 * Synthesize the wording for a non-message system event (item_type != 0). These
 * rows carry no text — Messages renders them from participant names. We produce
 * a best-effort sentence; unknown event types return '' (so they're skipped
 * rather than mislabeled). `who` is the actor's display name.
 */
function systemEventText(row, who) {
  const actor = row.is_from_me ? 'You' : who || 'They';
  switch (row.item_type) {
    case 1: // participant added / removed
      return row.group_action_type === 1 ? `${actor} removed someone from the conversation` : `${actor} added someone to the conversation`;
    case 2: // group name change
      return `${actor} changed the group name`;
    case 3: // participant left
      return `${actor} left the conversation`;
    case 4: // share location / shareplay started
      return `${actor} shared their location`;
    default:
      return '';
  }
}

/** Apple's on-device transcript of a voice message, if present (else ''). */
export function decodeAudioTranscript(row) {
  if (!row.is_audio_message || !row.attributedBody) return '';
  try {
    const parsed = parseAttributedBody(Buffer.from(row.attributedBody));
    return parsed && parsed.audioTranscription ? parsed.audioTranscription : '';
  } catch {
    return '';
  }
}

/** The target message GUID a tapback refers to (assoc guid = "p:<part>/<guid>"). */
function tapbackTargetGuid(assocGuid) {
  if (!assocGuid) return null;
  const slash = assocGuid.lastIndexOf('/');
  if (slash >= 0) return assocGuid.slice(slash + 1);
  const colon = assocGuid.indexOf(':');
  return colon >= 0 ? assocGuid.slice(colon + 1) : assocGuid;
}

const URL_BALLOON = 'com.apple.messages.URLBalloonProvider';

function classifyAttachment(att) {
  const mime = (att.mime_type || '').toLowerCase();
  const uti = (att.uti || '').toLowerCase();
  const name = (att.transfer_name || att.filename || '').toLowerCase();
  if (att.is_sticker) return 'sticker';
  if (mime.startsWith('image/') || uti.includes('image') || /\.(heic|heif|jpg|jpeg|png|gif|webp|tiff?|bmp)$/.test(name))
    return 'image';
  if (mime.startsWith('video/') || uti.includes('movie') || uti.includes('video') || /\.(mov|mp4|m4v|3gp)$/.test(name))
    return 'video';
  if (mime.startsWith('audio/') || uti.includes('audio') || /\.(caf|m4a|amr|wav|mp3|aac)$/.test(name))
    return 'audio';
  if (uti.includes('vcard') || /\.vcf$/.test(name) || mime.includes('vcard')) return 'contact';
  if (uti.includes('location') || /\.(vlocation|loc)$/.test(name) || mime.includes('location')) return 'location';
  return 'file';
}

/** Build ordered parts (text + attachments + cards) for a single message. */
function buildParts(row, text, attachments) {
  const audioMeta = {
    isVoiceMessage: !!row.is_audio_message,
    expireState: row.expire_state || 0,
    isPlayed: !!row.is_played,
    transcript: row.is_audio_message ? decodeAudioTranscript(row) : '',
  };
  const parts = [];

  // Rich URL link preview balloon.
  if (row.balloon_bundle_id === URL_BALLOON) {
    // The preview image is the largest attachment (Messages stores it as a
    // .pluginPayloadAttachment; the small one is the favicon/icon).
    const imageAtts = attachments.slice().sort((a, b) => (b.total_bytes || 0) - (a.total_bytes || 0));
    parts.push({
      kind: 'linkCard',
      url: text.trim(),
      payload: row.payload_data || null,
      imageAttachment: imageAtts[0] || null,
    });
    return parts;
  }
  // Other app balloons (GamePigeon, Apple Cash, Find My, Photos app, etc.).
  if (row.balloon_bundle_id) {
    const decoded = row.payload_data ? parseAppPayload(row.payload_data) : null;
    parts.push({
      kind: 'appCard',
      bundleId: row.balloon_bundle_id,
      text: text.trim(),
      caption: decoded?.caption || '',
      subtitle: decoded?.subtitle || '',
      imageDataUri: decoded?.imageDataUri || null,
    });
    return parts;
  }

  const atts = attachments.slice();
  // Split the text on the attachment placeholder, interleaving attachments.
  if (atts.length && text.includes(OBJ_REPLACEMENT)) {
    const segments = text.split(OBJ_REPLACEMENT);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i].trim();
      if (seg) parts.push({ kind: 'text', text: seg });
      if (i < segments.length - 1) {
        const att = atts.shift();
        if (att) parts.push(attachmentPart(att, audioMeta));
      }
    }
    // Any leftover attachments (more atts than placeholders) append at the end.
    for (const att of atts) parts.push(attachmentPart(att, audioMeta));
    return parts;
  }

  // No placeholders: attachments (if any) first, then text. Matches the common
  // case of a single image with an optional caption beneath it.
  for (const att of atts) parts.push(attachmentPart(att, audioMeta));
  const clean = text.replace(new RegExp(OBJ_REPLACEMENT, 'g'), '').trim();
  if (clean) parts.push({ kind: 'text', text: clean });
  return parts;
}

function attachmentPart(att, audioMeta) {
  const kind = classifyAttachment(att);
  const part = { kind, attachment: att };
  if (kind === 'audio' && audioMeta) {
    part.isVoiceMessage = audioMeta.isVoiceMessage;
    part.expireState = audioMeta.expireState;
    part.isPlayed = audioMeta.isPlayed;
    part.transcript = audioMeta.transcript;
  }
  return part;
}

/**
 * Build the conversation model.
 * @param {object[]} rows - message rows (chronological)
 * @param {Map<number,object[]>} attachmentsByMsg
 * @param {object} identity - { name, monogram, photoDataUri }
 * @param {object} opts - { gapMinutes?: number }
 */
export function buildConversation(rows, attachmentsByMsg, identity, opts = {}) {
  const gapMs = (opts.gapMinutes ?? 60) * 60 * 1000;
  const recoverable = opts.recoverable || [];
  const includeDeleted = opts.includeDeleted !== false;
  for (const r of recoverable) r.__deleted = true;

  // Index by guid for reaction/reply resolution. Deleted messages are included
  // so a reply whose original was deleted can still quote it.
  const byGuid = new Map();
  for (const r of rows) byGuid.set(r.guid, r);
  for (const r of recoverable) if (!byGuid.has(r.guid)) byGuid.set(r.guid, r);

  // The render timeline: live messages, plus (optionally) deleted ones merged
  // back in chronological order so they appear where they were sent.
  const timeline = includeDeleted
    ? [...rows, ...recoverable].sort((a, b) => Number(a.date) - Number(b.date) || a.rowid - b.rowid)
    : rows;

  // First pass: collect reactions onto their targets (net of add/remove).
  // reactionsByTarget: guid -> Map(reactorKey -> {kind, glyph, fromMe, ts})
  const reactionsByTarget = new Map();
  for (const r of rows) {
    const t = r.associated_message_type;
    if (!t) continue;
    const isAdd = t >= REACTION_ADD_MIN && t <= REACTION_ADD_MAX;
    const isRemove = t >= REACTION_REMOVE_MIN && t <= REACTION_REMOVE_MAX;
    if (!isAdd && !isRemove) continue;
    const targetGuid = tapbackTargetGuid(r.associated_message_guid);
    if (!targetGuid) continue;
    if (!reactionsByTarget.has(targetGuid)) reactionsByTarget.set(targetGuid, new Map());
    const set = reactionsByTarget.get(targetGuid);
    const reactorKey = `${r.is_from_me ? 'me' : 'them'}`; // 1:1 has at most two reactors
    const baseType = isAdd ? t : t - 1000;
    let kind, glyph, stickerGuid = null;
    if (REACTION_TYPES[baseType]) {
      ({ kind, glyph } = REACTION_TYPES[baseType]);
    } else {
      // 2006/2007 = sticker or custom-emoji reaction. A sticker reaction carries
      // an image attachment; an emoji reaction carries the glyph.
      const atts = attachmentsByMsg.get(r.rowid) || [];
      const sticker = atts.find((a) => a.is_sticker) || atts.find((a) => /image|sticker/.test((a.uti || '') + (a.mime_type || '')));
      if (sticker) {
        kind = 'sticker';
        glyph = '';
        stickerGuid = sticker.guid;
      } else {
        kind = 'emoji';
        glyph = r.associated_message_emoji || '⭐';
      }
    }
    const slot = `${reactorKey}:${kind}:${glyph || stickerGuid}`;
    if (isAdd) {
      set.set(slot, { kind, glyph, fromMe: !!r.is_from_me, ts: r.date, stickerGuid });
    } else {
      set.delete(slot);
    }
  }

  // Second pass: build bubbles for "real" messages (skip tapbacks).
  const items = []; // flat: {type:'sep'|'bubble'|'system', ...}
  let lastTs = null;
  let lastSender = null;

  for (const r of timeline) {
    // Only skip *actual* tapbacks (handled in the reaction pass above). Other
    // non-zero associated types (e.g. 2, 3, sticker-on-message 1000) are real
    // content and must still render.
    const at = r.associated_message_type;
    if ((at >= REACTION_ADD_MIN && at <= REACTION_ADD_MAX) || (at >= REACTION_REMOVE_MIN && at <= REACTION_REMOVE_MAX)) continue;
    const date = macAbsToDate(r.date);
    if (!date) continue;

    // System / non-bubble messages (group events). Rare in 1:1. These rows have
    // no text, so synthesize the wording from the event type when possible.
    if (r.item_type && r.item_type !== 0) {
      const sysText = decodeMessageText(r) || systemEventText(r, identity.name);
      if (sysText) items.push({ type: 'system', text: sysText, date });
      lastTs = date.getTime();
      lastSender = null;
      continue;
    }

    const text = decodeMessageText(r);
    const attachments = attachmentsByMsg.get(r.rowid) || [];
    const parts = buildParts(r, text, attachments);

    // Drop genuinely empty messages (no text, no attachments, no balloon).
    const hasContent = parts.some(
      (p) => (p.kind === 'text' && p.text) || p.kind !== 'text'
    );
    if (!hasContent && !r.balloon_bundle_id) {
      continue;
    }

    const sender = r.is_from_me ? 'me' : 'them';
    const ts = date.getTime();

    // Time separator: at start, on a day change, or after a long gap.
    const needSep =
      lastTs === null ||
      ts - lastTs >= gapMs ||
      !sameDay(new Date(lastTs), date);
    if (needSep) {
      items.push({ type: 'sep', date });
      lastSender = null; // a separator always breaks bubble grouping
    }

    // Reactions for this message.
    const rmap = reactionsByTarget.get(r.guid);
    const reactions = rmap ? [...rmap.values()] : [];

    // Reply (quoted original). If the original was deleted but is still in the
    // recoverable store we can quote it (marked deleted); if it's gone entirely
    // we still show the reply, pointing at an unavailable original — as iMessage
    // does when you reply to a since-deleted message.
    let reply = null;
    if (r.thread_originator_guid) {
      const orig = byGuid.get(r.thread_originator_guid);
      if (orig) {
        const origText = decodeMessageText(orig).replace(new RegExp(OBJ_REPLACEMENT, 'g'), '🖼').trim();
        reply = {
          sender: orig.is_from_me ? 'me' : 'them',
          snippet: origText || 'Attachment',
          senderName: orig.is_from_me ? 'You' : identity.name,
          deleted: !!orig.__deleted,
        };
      } else {
        reply = { sender: 'them', snippet: '', senderName: '', deleted: true, missing: true };
      }
    }

    const startsGroup = sender !== lastSender;

    items.push({
      type: 'bubble',
      sender,
      date,
      startsGroup,
      parts,
      reactions,
      reply,
      subject: decodeSubject(r),
      edited: !!r.date_edited,
      editHistory: r.date_edited && r.message_summary_info ? parseEditVersions(r.message_summary_info) : [],
      effect: effectName(r.expressive_send_style_id),
      unsent: !!r.date_retracted,
      deleted: !!r.__deleted,
      senderName: r.is_from_me ? 'You' : identity.name,
      expressive: r.expressive_send_style_id || null,
      service: r.service,
      isDelivered: !!r.is_delivered,
      dateRead: r.date_read ? macAbsToDate(r.date_read) : null,
      guid: r.guid,
    });

    lastTs = ts;
    lastSender = sender;
  }

  // Mark the last bubble in each consecutive same-sender run as the tail bubble.
  for (let i = 0; i < items.length; i++) {
    if (items[i].type !== 'bubble') continue;
    const next = items[i + 1];
    items[i].endsGroup = !next || next.type !== 'bubble' || next.sender !== items[i].sender;
  }

  // Receipt: show Delivered/Read under the final outgoing bubble of the range.
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].type === 'bubble') {
      if (items[i].sender === 'me' && !items[i].unsent && !items[i].deleted) {
        items[i].receipt = items[i].dateRead ? { kind: 'read', date: items[i].dateRead } : { kind: 'delivered' };
      }
      break;
    }
  }

  // Group into day sections.
  const days = [];
  let cur = null;
  for (const it of items) {
    const d = it.date;
    const key = dayKey(d);
    if (!cur || cur.dateKey !== key) {
      cur = { dateKey: key, date: startOfDay(d), items: [] };
      days.push(cur);
    }
    cur.items.push(it);
  }

  return { contact: identity, days };
}

// ---- date helpers ----
function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
export function dayKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
