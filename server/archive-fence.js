export const ARCHIVE_FENCE_MS = 10 * 60000;

export function archiveFenced(doc, sessionId, now = Date.now()) {
  return Object.values(doc.closeouts || {}).some(c => c.sessionId === sessionId && c.archive?.state === 'pending' && now - c.archive.at < ARCHIVE_FENCE_MS);
}

export const fencedMessage = sessionId => `Session ${sessionId} is being archived by its closeout, so it cannot take on new work.`;
