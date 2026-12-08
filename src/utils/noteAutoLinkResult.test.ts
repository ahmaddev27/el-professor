import { describe, expect, it } from 'vitest';
import { readAutoLinkAnswer } from './noteAutoLinkResult';

describe('readAutoLinkAnswer', () => {
  it('says nothing when no note waits', () => {
    expect(readAutoLinkAnswer({ data: { ok: true, notes: 0, linked: 0, skipped: {} }, error: null })).toBeNull();
  });
  it('carries the counts when notes waited', () => {
    expect(readAutoLinkAnswer({ data: { ok: true, notes: 3, linked: 2, skipped: { ambiguous: 1 } }, error: null }))
      .toEqual({ linked: 2, skipped: { ambiguous: 1 }, failed: 0 });
  });
  it('counts the notes that failed, never their ids or hints', () => {
    expect(readAutoLinkAnswer({ data: { ok: true, notes: 3, linked: 1, skipped: {},
      failed: [{ note_id: 'n1', hint: 'x' }, { note_id: 'n2', hint: 'y' }] }, error: null }))
      .toEqual({ linked: 1, skipped: {}, failed: 2 });
  });
  it('carries a refusal as an error, never as a count', () => {
    expect(readAutoLinkAnswer({ data: { ok: false, reason: 'not_authorized' }, error: null }))
      .toEqual({ error: 'not_authorized' });
  });
  it('carries a transport failure as an error', () => {
    expect(readAutoLinkAnswer({ data: null, error: { message: 'boom' } })).toEqual({ error: 'boom' });
  });
  it('treats an unreadable answer as an error', () => {
    expect(readAutoLinkAnswer({ data: null, error: null })).toEqual({ error: 'unknown' });
  });
});
