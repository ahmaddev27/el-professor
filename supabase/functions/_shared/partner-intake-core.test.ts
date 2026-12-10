import { describe, expect, it } from 'vitest'
import {
  answerForHint,
  normalisePartner,
  parseNoteSubmission,
  partnerKeyHash,
  PARTNER_KEY_HEADER,
} from './partner-intake-core'

const PEPPER = 'x'.repeat(32)

describe('partnerKeyHash', () => {
  it('is 64 lowercase hex characters, the form partner_connection_record demands', async () => {
    const hash = await partnerKeyHash(PEPPER, 'reidey', 'secret-token')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is deterministic, or a stored hash could never be matched again', async () => {
    const a = await partnerKeyHash(PEPPER, 'reidey', 'secret-token')
    const b = await partnerKeyHash(PEPPER, 'reidey', 'secret-token')
    expect(a).toBe(b)
  })

  it('binds the partner into the message, so one partner cannot replay another', async () => {
    const reidey = await partnerKeyHash(PEPPER, 'reidey', 'same-token')
    const other = await partnerKeyHash(PEPPER, 'anderer', 'same-token')
    expect(reidey).not.toBe(other)
  })

  it('reads the partner name in its normalised form, so casing cannot fork the hash', async () => {
    const plain = await partnerKeyHash(PEPPER, 'reidey', 't')
    const shouting = await partnerKeyHash(PEPPER, '  REIDEY ', 't')
    expect(shouting).toBe(plain)
  })

  it('separates the key, so a different key is a different hash', async () => {
    const a = await partnerKeyHash(PEPPER, 'reidey', 'one')
    const b = await partnerKeyHash(PEPPER, 'reidey', 'two')
    expect(a).not.toBe(b)
  })

  it('refuses a pepper under 32 characters rather than producing a weak hash', async () => {
    await expect(partnerKeyHash('short', 'reidey', 't')).rejects.toThrow(/pepper is too short/)
  })
})

describe('normalisePartner', () => {
  it('trims and lower-cases, the form the column CHECK demands', () => {
    expect(normalisePartner('  Reidey ')).toBe('reidey')
  })
})

describe('parseNoteSubmission', () => {
  const good = {
    partner: 'reidey',
    external_submission_id: 'sub-1',
    external_driver_id: 'drv-1',
    note_type: 'breakdown',
    note_text: 'Panne auf der A100',
  }

  it('reads a complete body', () => {
    const result = parseNoteSubmission(good)
    expect(result).toEqual({
      ok: true,
      value: {
        partner: 'reidey',
        external_submission_id: 'sub-1',
        external_driver_id: 'drv-1',
        note_type: 'breakdown',
        note_text: 'Panne auf der A100',
        start_date: null,
        end_date: null,
        is_full_day: false,
        start_time: null,
        end_time: null,
        vehicle_plate: null,
        ride_start_at: null,
        ride_offer_uuid: null,
        ride_ordered_at: null,
        ride_requested_at: null,
        ride_from: null,
        ride_to: null,
      },
    })
  })

  it('reads the ride reference as trimmed text, five fields, each optional', () => {
    const result = parseNoteSubmission({
      ...good,
      ride_offer_uuid: ' 3f2b9c1e-0000-4000-8000-000000000001 ',
      ride_ordered_at: '2026-11-03T08:15:00+01:00',
      ride_requested_at: '2026-11-03T08:12:00+01:00',
      ride_from: '  Hauptstrasse 1 ',
      ride_to: 'Bahnhof',
    })
    expect(result.ok && result.value).toMatchObject({
      ride_offer_uuid: '3f2b9c1e-0000-4000-8000-000000000001',
      ride_ordered_at: '2026-11-03T08:15:00+01:00',
      ride_requested_at: '2026-11-03T08:12:00+01:00',
      ride_from: 'Hauptstrasse 1',
      ride_to: 'Bahnhof',
    })
  })

  it('never refuses a note over its ride reference: a value that is not text is read as absent', () => {
    for (const value of [12, true, { a: 1 }, ['x'], '   ']) {
      const result = parseNoteSubmission({
        ...good, ride_offer_uuid: value, ride_ordered_at: value, ride_requested_at: value,
        ride_from: value, ride_to: value,
      })
      expect(result.ok).toBe(true)
      expect(result.ok && result.value.ride_offer_uuid).toBeNull()
      expect(result.ok && result.value.ride_to).toBeNull()
    }
  })

  it('reads the ride start as text, trimmed, and leaves judging it to the database', () => {
    const result = parseNoteSubmission({ ...good, ride_start_at: ' 2026-11-03T08:15:00+01:00 ' })
    expect(result.ok && result.value.ride_start_at).toBe('2026-11-03T08:15:00+01:00')
    // A value with no offset is the database's to drop, not ours to refuse.
    const bare = parseNoteSubmission({ ...good, ride_start_at: '2026-11-03T08:15:00' })
    expect(bare.ok && bare.value.ride_start_at).toBe('2026-11-03T08:15:00')
    const blank = parseNoteSubmission({ ...good, ride_start_at: '   ' })
    expect(blank.ok && blank.value.ride_start_at).toBeNull()
  })

  it('never refuses a note over its ride start: a value that is not text is read as absent', () => {
    for (const value of [1764751200, true, { at: 'x' }, ['2026-11-03T08:15:00Z']]) {
      const result = parseNoteSubmission({ ...good, ride_start_at: value })
      expect(result.ok).toBe(true)
      expect(result.ok && result.value.ride_start_at).toBeNull()
    }
  })

  it('ignores a key it does not know, so a newer app never breaks an older intake', () => {
    const result = parseNoteSubmission({ ...good, ride_reference: 'trip-42', occurred_at: 'gestern' })
    expect(result.ok).toBe(true)
    expect(result.ok && Object.keys(result.value)).not.toContain('ride_reference')
    expect(result.ok && Object.keys(result.value)).not.toContain('occurred_at')
  })

  it('reads the vehicle plate, trimmed, and leaves judging it to the database', () => {
    const result = parseNoteSubmission({ ...good, vehicle_plate: '  B-XX 1234 ' })
    expect(result.ok && result.value.vehicle_plate).toBe('B-XX 1234')
    // Whether a blank plate is acceptable depends on the note type, which only
    // the database derives: a blank one is read as absent, not refused here.
    const blank = parseNoteSubmission({ ...good, vehicle_plate: '   ' })
    expect(blank.ok && blank.value.vehicle_plate).toBeNull()
  })

  it('refuses a plate that is not text', () => {
    expect(parseNoteSubmission({ ...good, vehicle_plate: 1234 }))
      .toEqual({ ok: false, reason: 'invalid_request', field: 'vehicle_plate' })
  })

  it.each(['partner', 'external_submission_id', 'external_driver_id', 'note_type'])(
    'refuses a body with no %s, naming the field',
    (field) => {
      const body: Record<string, unknown> = { ...good }
      delete body[field]
      expect(parseNoteSubmission(body)).toEqual({ ok: false, reason: 'invalid_request', field })
    },
  )

  it('treats a blank string as absent', () => {
    expect(parseNoteSubmission({ ...good, partner: '   ' }))
      .toEqual({ ok: false, reason: 'invalid_request', field: 'partner' })
  })

  it('refuses something that is not an object at all', () => {
    for (const body of [null, 'a string', 42, [1, 2]]) {
      expect(parseNoteSubmission(body)).toEqual({ ok: false, reason: 'invalid_body' })
    }
  })

  it('lets note_text be absent, because an empty note is still a note', () => {
    const body: Record<string, unknown> = { ...good }
    delete body.note_text
    const result = parseNoteSubmission(body)
    expect(result.ok && result.value.note_text).toBe('')
  })

  it('refuses a note_text that is not a string, rather than coercing it', () => {
    expect(parseNoteSubmission({ ...good, note_text: { de: 'x' } }))
      .toEqual({ ok: false, reason: 'invalid_request', field: 'note_text' })
  })

  it('lower-cases the note type, so the database compares one form', () => {
    const result = parseNoteSubmission({ ...good, note_type: 'BREAKDOWN' })
    expect(result.ok && result.value.note_type).toBe('breakdown')
  })

  it.each(['start_date', 'end_date'])('refuses a %s that is not ISO', (field) => {
    expect(parseNoteSubmission({ ...good, [field]: '01.05.2026' }))
      .toEqual({ ok: false, reason: 'invalid_request', field })
  })

  it('takes an ISO range as given', () => {
    const result = parseNoteSubmission({ ...good, start_date: '2026-05-01', end_date: '2026-05-03' })
    expect(result.ok && [result.value.start_date, result.value.end_date])
      .toEqual(['2026-05-01', '2026-05-03'])
  })

  it('refuses a non-boolean is_full_day instead of reading it as true', () => {
    expect(parseNoteSubmission({ ...good, is_full_day: 'yes' }))
      .toEqual({ ok: false, reason: 'invalid_request', field: 'is_full_day' })
  })

  it('passes the times through untouched — the database decides whether 25:00 is a time', () => {
    const result = parseNoteSubmission({ ...good, start_time: '25:00' })
    expect(result.ok && result.value.start_time).toBe('25:00')
  })

  it('does NOT judge the note type: the allow-list lives in one place', () => {
    // An unknown type must reach the database and be refused there, so there is
    // only ever one list to keep. If this ever starts failing because the parser
    // learned the list, two places can now disagree. (`sick` is on the list
    // since 13.10.2026; the point stands for any type.)
    const result = parseNoteSubmission({ ...good, note_type: 'sick' })
    expect(result.ok).toBe(true)
  })
})

describe('answerForHint', () => {
  it('answers a caller fault with 400', () => {
    expect(answerForHint('invalid_request')).toEqual({
      status: 400, body: { ok: false, reason: 'invalid_request' },
    })
  })

  it.each([
    'note_type_not_transferable',
    'unknown_note_type',
    'vehicle_required',
    'invalid_vehicle_plate',
    'invalid_start_time',
    'invalid_end_time',
    'invalid_range',
    'range_too_long',
  ])('answers the final refusal %s with 200, so a queue does not retry it', (hint) => {
    expect(answerForHint(hint)).toEqual({ status: 200, body: { ok: false, reason: hint } })
  })

  it('answers an unknown hint with 500, never a silent 200', () => {
    // A refusal this build has not heard of is the case where the caller SHOULD
    // retry and a person should look. A 200 would make it read as a rejected note.
    for (const hint of ['something_new', '', null, undefined]) {
      expect(answerForHint(hint)).toEqual({ status: 500, body: { ok: false, reason: 'server_error' } })
    }
  })
})

describe('the header', () => {
  it('is the one the function reads and the one ridy sends', () => {
    expect(PARTNER_KEY_HEADER).toBe('X-Partner-Key')
  })
})
