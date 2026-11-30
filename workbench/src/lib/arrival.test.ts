import { describe, expect, it } from 'vitest'

import type { Sending } from '@/api/client'

import { arrivalNote } from './arrival'

const posted = (over: Partial<Sending>): Sending => ({
  state: 'posted', reason: null, next_try_at: null, can_send_back: false, as_expense: false, ...over,
})  // prettier-ignore

describe('arrivalNote (decision 114)', () => {
  it('asks for Mark as Open on a draft', () => {
    expect(arrivalNote(posted({ arrived_as: 'draft' }), 'Zoho Books')).toEqual({
      tone: 'text-success',
      short: 'Draft there: check it, then Mark as Open',
      long: 'Posted to Zoho Books as a draft: check it there, then Mark as Open.',
    })
  })

  it('says a bill waits for approval there', () => {
    expect(arrivalNote(posted({ arrived_as: 'awaiting_approval' }), 'Xero').short).toBe(
      'Waiting for approval there',
    )
  })

  it('warns when a bill is final there, never calling it a draft', () => {
    const note = arrivalNote(posted({ arrived_as: 'final' }), 'Zoho Books')
    expect(note.tone).toBe('text-warning')
    expect(note.short).toBe('Final there, not a draft: check it now')
  })

  it('an expense is an expense, final as expected', () => {
    expect(arrivalNote(posted({ as_expense: true, arrived_as: 'final' }), 'Zoho Books')).toEqual({
      tone: 'text-success', short: 'As an expense', long: 'Posted to Zoho Books as an expense.',
    })  // prettier-ignore
  })

  it('claims nothing for one posted before it was recorded', () => {
    expect(arrivalNote(posted({}), 'Zoho Books')).toEqual({
      tone: 'text-success', short: '', long: 'Posted to Zoho Books.',
    })  // prettier-ignore
  })
})
