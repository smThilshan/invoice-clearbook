import type { DocumentDetail } from '@/api/client'
import { historyLine } from '@/lib/history'
import { formatDateTime } from '@/lib/labels'
import { cn } from '@/lib/utils'

/** Decision 115: who did what to this document, and when, oldest first. Closed by default: its
 * summary already names who approved it and who sent it. */
export function DocumentHistory({ document, system }: { document: DocumentDetail; system: string }) {
  if (!document.history.length) return null
  const who = [
    document.approved_by && `approved by ${document.approved_by}`,
    document.sent_by && `sent by ${document.sent_by}`,
  ].filter(Boolean)
  return (
    <details className="rounded-lg border px-4 py-2 text-sm">
      <summary className="cursor-pointer select-none font-medium">
        History{who.length ? <span className="font-normal text-muted-foreground">: {who.join(', ')}</span> : null}
      </summary>
      <ol aria-label="History" className="mt-2 divide-y">
        {document.history.map((entry, index) => {
          const line = historyLine(entry, system)
          return (
            <li key={index} className="flex gap-4 py-1.5">
              <time dateTime={entry.at} className="w-36 shrink-0 text-muted-foreground">
                {formatDateTime(entry.at)}
              </time>
              <span className={cn(!line.person && 'text-muted-foreground')}>
                {line.text} by <span className={cn(line.person && 'font-medium')}>{line.who}</span>
                {line.after ?? ''}
                {line.reason ? `: ${line.reason}` : ''}
              </span>
            </li>
          )
        })}
      </ol>
    </details>
  )
}
