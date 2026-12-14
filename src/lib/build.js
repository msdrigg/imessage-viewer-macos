// Orchestration: resolve a conversation, fetch + transcode, and build the model.
import { resolveConversation, fetchMessages, fetchRecoverableMessages, fetchAttachments } from './db.js';
import { resolveIdentity } from './contacts.js';
import { prepareAllAttachments } from './attachments.js';
import { buildConversation } from './model.js';
import { attachAssets } from './render.js';

/** Resolve the conversation target (chats + display identity). Cheap. */
export function resolveTarget(db, identifier, { name = null, useContacts = true } = {}) {
  const { handles, chats } = resolveConversation(db, [identifier]);
  if (!chats.length) return { error: 'no-conversation', handles, chats };
  const ids = [...new Set(handles.map((h) => h.id))];
  const identity = resolveIdentity(ids.length ? ids : [identifier], { nameOverride: name, useContacts });
  return { identity, handles, chats, ids };
}

/**
 * Fetch messages for the resolved chats, transcode attachments into `assetsDir`
 * (used as a persistent cache), and build the render model.
 */
export async function buildModel(
  db,
  { chats, identity, from = null, to = null, assetsDir, onProgress = null, gapMinutes = 60, includeDeleted = true }
) {
  const chatRowids = chats.map((c) => c.rowid);
  const rows = fetchMessages(db, chatRowids, { from, to });
  if (!rows.length) return { error: 'no-messages' };

  // Deleted messages still in "Recently Deleted": used to resolve replies whose
  // original was deleted, and (when includeDeleted) rendered faded + labeled.
  const recoverable = fetchRecoverableMessages(db, chatRowids, { from, to });

  // Transcode attachments for both live and deleted messages.
  const allRowids = [...rows.map((r) => r.rowid), ...recoverable.map((r) => r.rowid)];
  const attByMsg = fetchAttachments(db, allRowids);
  const mgr = await prepareAllAttachments(attByMsg, assetsDir, { onProgress });

  const model = buildConversation(rows, attByMsg, identity, { gapMinutes, recoverable, includeDeleted });
  attachAssets(model, mgr);
  return { model, mgr, rows };
}
