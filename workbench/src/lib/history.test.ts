import { describe, expect, it } from 'vitest'

import type { HistoryEntry } from '@/api/client'

import { historyLine, whoText } from './history'

const at = '2026-12-03T15:43:00'
const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  at, event: 'approved', by: null, reason: null, arrived_as: null, ...over,
})  // prettier-ignore

describe('historyLine (decision 115)', () => {
  it('names the person, or Clearbook for its own steps', () => {
    expect(historyLine(entry({ by: 'Ira' }), 'Xero')).toEqual({ who: 'Ira', person: true, text: 'Approved' })
    expect(historyLine(entry({ event: 'read' }), 'Xero')).toEqual({
      who: 'Clearbook', person: false, text: 'Read and checked',
    })  // prettier-ignore
  })

  it.each([
    ['draft', ', as a draft'],
    ['awaiting_approval', ', waiting for approval there'],
    ['final', ', as final (not a draft)'],
  ] as const)('says how a posted document arrived: %s', (arrived, after) => {
    expect(historyLine(entry({ event: 'posted', arrived_as: arrived }), 'Zoho Books')).toMatchObject({
      text: 'Posted to Zoho Books', after,
    })  // prettier-ignore
  })

  it('claims nothing about how an old posted document arrived', () => {
    expect(historyLine(entry({ event: 'posted' }), 'Xero')).toEqual({
      who: 'Clearbook', person: false, text: 'Posted to Xero',
    })  // prettier-ignore
  })

  it('keeps the reason of a refusal, and words a rejection reason', () => {
    expect(historyLine(entry({ event: 'send_failed', reason: 'made-up refusal' }), 'Xero')).toMatchObject({
      text: 'Xero did not take it: back to review', reason: 'made-up refusal',
    })  // prettier-ignore
    expect(historyLine(entry({ event: 'rejected', by: 'Ira', reason: 'ALREADY_RECORDED' }), 'Xero').reason).toBe(
      'already entered by hand',
    )
  })
})

describe('whoText', () => {
  it('gives the approver, and who sent it only when someone else did', () => {
    expect(whoText('Ira', 'Ira')).toEqual(['Ira'])
    expect(whoText('Ira', 'Eva')).toEqual(['Ira', 'sent by Eva'])
    expect(whoText('Ira', null)).toEqual(['Ira'])
    expect(whoText(undefined, undefined)).toEqual([])
  })
})
