import type { HistoryEntry } from '@/api/client'

/** Decision 115: one step of a document's history in words. `who` is the person's name, or
 * "Clearbook" for its own steps (shown greyed). */
export type HistoryLine = { who: string; person: boolean; text: string; after?: string; reason?: string }

const REJECT_REASONS: Record<string, string> = {
  DUPLICATE: 'a duplicate',
  ALREADY_RECORDED: 'already entered by hand',
  WRONG_RESTAURANT: 'belongs to another business',
  UNREADABLE: 'unreadable or incomplete',
  OTHER: 'other',
}

const ARRIVED: Record<string, string> = {
  draft: ', as a draft',
  awaiting_approval: ', waiting for approval there',
  final: ', as final (not a draft)',
}

export function historyLine(entry: HistoryEntry, system: string): HistoryLine {
  const who = entry.by ?? 'Clearbook'
  const line = (text: string, reason?: string | null, after?: string): HistoryLine => ({
    who, person: entry.by !== null, text, ...(after ? { after } : {}), ...(reason ? { reason } : {}),
  })  // prettier-ignore
  switch (entry.event) {
    case 'run_started': return line('Run started')
    case 'read': return line('Read and checked')
    case 'read_failed': return line('Could not be read', entry.reason)
    case 'read_again': return line('Asked to read it again')
    case 'parked': return line('Parked: not a document to post')
    case 'unparked': return line('Back in review from Parked')
    case 'approved': return line('Approved')
    case 'approval_undone': return line('Approval undone before sending')
    case 'sent': return line(`Sent to ${system}`)
    case 'posted': return line(`Posted to ${system}`, null, ARRIVED[entry.arrived_as ?? ''])
    case 'send_failed': return line(`${system} did not take it: back to review`, entry.reason)
    case 'sent_back': return line('Sent back to review after a failed send', entry.reason)
    case 'deleted_there': return line(`Deleted in ${system}: back to review`)
    case 'rejected':
      return line('Rejected', entry.reason ? (REJECT_REASONS[entry.reason] ?? entry.reason) : null)
    case 'brought_back': return line('Brought back from Rejected')
    default: return line('Changed', entry.reason)
  }
}

/** The short "who" for a list row: who approved it, and who sent it when someone else did. */
export function whoText(approvedBy: string | null | undefined, sentBy: string | null | undefined): string[] {
  const lines: string[] = []
  if (approvedBy) lines.push(approvedBy)
  if (sentBy && sentBy !== approvedBy) lines.push(`sent by ${sentBy}`)
  return lines
}
