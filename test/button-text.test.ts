import { describe, expect, it } from 'vitest'

import { defaultText, replyMessage } from '../src/client/index.js'

describe('what the button says', () => {
  it('says a partial refresh went only partly through, and keeps the panel open', () => {
    const out = replyMessage(500, { refreshed: false, reason: 'revalidate', count: 2, failed: 1, audited: true })
    expect(out.done).toBe(false)
    expect(out.message).toBe('Only part of the refresh went through: 2 tags were refreshed and 1 was not. Try again in a few seconds.')
    expect(out.message).not.toContain(defaultText.done(2))
  })
  it('uses singular words for one tag', () => {
    expect(replyMessage(500, { reason: 'revalidate', count: 1, failed: 2 }).message).toContain('1 tag was refreshed and 2 were not')
  })
  it('says nothing was refreshed when every tag failed', () => {
    expect(replyMessage(500, { reason: 'revalidate', count: 0, failed: 3 })).toEqual({ message: defaultText.noneRefreshed, done: false })
  })
  it('says the record was not saved after a partial refresh', () => {
    const out = replyMessage(500, { reason: 'revalidate', count: 2, failed: 1, audited: false })
    expect(out.message).toContain(defaultText.partialNotAudited)
    expect(out.message).not.toContain(defaultText.notAudited)
  })
  it('falls back to the plain failure for any other refusal', () => {
    for (const [status, body] of [[500, { error: 'x' }], [403, null], [415, { reason: 'contentType' }], [500, { reason: 'revalidate' }]] as const) {
      expect(replyMessage(status, body)).toEqual({ message: defaultText.failed, done: false })
    }
  })
  it('says busy for 429', () => {
    expect(replyMessage(429, null)).toEqual({ message: defaultText.busy, done: false })
  })
  it('reports a full refresh, warming and the audit as before, and closes the panel', () => {
    expect(replyMessage(200, { refreshed: true, count: 3, failed: 0, audited: true, warmed: { failed: 0 } })).toEqual({ message: 'Refreshed 3 tags.', done: true })
    expect(replyMessage(200, { count: 0, audited: true }).message).toBe(defaultText.nothing)
    const out = replyMessage(200, { count: 1, audited: false, warmed: { failed: 1, timedOut: 2, skipped: 3 } })
    expect(out.message).toBe([defaultText.done(1), defaultText.warmFailed(1), defaultText.warmTimedOut(2), defaultText.warmSkipped(3), defaultText.notAudited].join(' '))
  })
  it('takes replaced words', () => {
    const text = { ...defaultText, partial: (n: number, f: number) => `P ${n}/${f}` }
    expect(replyMessage(500, { reason: 'revalidate', count: 4, failed: 1 }, text).message).toBe('P 4/1')
  })
})
