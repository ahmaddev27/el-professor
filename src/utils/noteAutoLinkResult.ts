/**
 * What the import's call to note_trip_autolink_import came to, as the import
 * result carries it. A failure never fails the import: the rides are written
 * and the notes can be linked by hand, so the failure is only said.
 */
export type AutoLinkOutcome =
  | { linked: number; skipped: Record<string, number>; failed: number }
  | { error: string };

interface RpcAnswer {
  data: unknown;
  error: { message?: string } | null;
}

/** The notes waiting is the RPC's `notes`; with none there is nothing to say. */
export function readAutoLinkAnswer(answer: RpcAnswer): AutoLinkOutcome | null {
  if (answer.error) return { error: answer.error.message ?? 'unknown' };
  const d = answer.data as { ok?: boolean; reason?: string; notes?: number; linked?: number;
    skipped?: Record<string, number>; failed?: unknown[] } | null;
  if (!d || d.ok !== true) return { error: d?.reason ?? 'unknown' };
  if (!d.notes) return null;
  return { linked: d.linked ?? 0, skipped: d.skipped ?? {}, failed: Array.isArray(d.failed) ? d.failed.length : 0 };
}
