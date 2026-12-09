// Purpose: Live "done of total" for a bulk upload, so the client's loader can show a count while the request runs.
// Responsibilities: a long loop calls trackProgress(total) and then the returned tick() per row; GET /bulk-progress/:id
//   reads it back. The client names the upload with an X-Progress-Id header; without one, nothing is recorded.
// Important: kept in memory and readable only by the user who started the upload. It is a display aid: if it is missing
//   the upload itself is unaffected.
import { currentRequest } from './request-context';

interface Entry {
  requestId: string;
  done: number;
  total: number;
  at: number;
}

const KEEP_MS = 10 * 60_000;
const entries = new Map<string, Entry>();

export function trackProgress(total: number): () => void {
  const request = currentRequest();
  if (!request?.progressId || !request.user) return () => undefined;
  const now = Date.now();
  for (const [key, old] of entries) if (now - old.at > KEEP_MS) entries.delete(key);
  const key = `${request.user.id}:${request.progressId}`;
  // A step inside the same upload (the leave rows of an attendance sheet) counts toward the total already set.
  let entry = entries.get(key);
  if (entry?.requestId !== request.requestId) {
    entry = { requestId: request.requestId, done: 0, total, at: now };
    entries.set(key, entry);
  }
  const current = entry;
  return () => {
    current.done = Math.min(current.total, current.done + 1);
    current.at = Date.now();
  };
}

export function readProgress(userId: string, progressId: string): { done: number; total: number } {
  const entry = entries.get(`${userId}:${progressId}`);
  return { done: entry?.done ?? 0, total: entry?.total ?? 0 };
}
