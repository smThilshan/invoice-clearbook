import type { Sending } from '@/api/client'

/** Decision 114: how a posted document arrived in the accounting system, and what someone there
 * still has to do with it. One wording for the document page and the Posted list. */
export type ArrivalNote = { tone: 'text-success' | 'text-warning'; short: string; long: string }

export function arrivalNote(sending: Sending, system: string): ArrivalNote {
  if (sending.as_expense)
    return { tone: 'text-success', short: 'As an expense', long: `Posted to ${system} as an expense.` }
  if (sending.arrived_as === 'draft')
    return {
      tone: 'text-success',
      short: 'Draft there: check it, then Mark as Open',
      long: `Posted to ${system} as a draft: check it there, then Mark as Open.`,
    }
  if (sending.arrived_as === 'awaiting_approval')
    return {
      tone: 'text-success',
      short: 'Waiting for approval there',
      long: `Posted to ${system}, waiting for approval there.`,
    }
  if (sending.arrived_as === 'final')
    return {
      tone: 'text-warning',
      short: 'Final there, not a draft: check it now',
      long: `Posted to ${system} as final, not as a draft: it is already in the books there. Check it in ${system} now.`,
    }
  // Posted before decision 114: how it arrived was not recorded, so nothing is claimed.
  return { tone: 'text-success', short: '', long: `Posted to ${system}.` }
}
