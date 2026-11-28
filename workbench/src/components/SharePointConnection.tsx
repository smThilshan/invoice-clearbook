import { CircleCheck, Link2, Unplug } from 'lucide-react'

import { useDisconnectSharePoint, useSharePointStatus } from '@/api/queries'
import { ErrorAlert } from '@/components/ErrorAlert'
import { Button } from '@/components/ui/button'

/** The logged-in user's own SharePoint sign-in (decisions 83, 113): each person signs in once
 * with their own Microsoft account and sees only what SharePoint lets them see. Connect /
 * Connect again / Disconnect, for everyone. `back`: the page the sign-in returns to.
 * `showConnected`: false hides the line once connected (the Run page shows the picker instead). */
export function SharePointConnection({ back, showConnected = true }: { back: 'clients' | 'run'; showConnected?: boolean }) {
  const status = useSharePointStatus()
  const disconnect = useDisconnectSharePoint()
  const connectUrl = `/api/sharepoint/connect?${new URLSearchParams({ back })}`

  if (status.isPending) return <p className="text-sm text-muted-foreground">Checking SharePoint…</p>
  if (status.isError) return <ErrorAlert title="SharePoint could not be checked" error={status.error} />
  const data = status.data
  if (!data.configured) {
    return <p className="text-sm text-muted-foreground">SharePoint is not set up on this server.</p>
  }

  if (data.connected && !data.needs_reconnect) {
    if (!showConnected) return null
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="flex items-center gap-1.5">
          <CircleCheck className="size-4 text-success" aria-hidden />
          Your SharePoint: connected as {data.account_name}
          {data.account_email ? ` (${data.account_email})` : ''}. Read only: nothing in SharePoint is changed.
        </p>
        <Button size="sm" variant="ghost" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
          <Unplug aria-hidden />
          {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-2 text-sm">
      <p>
        {data.needs_reconnect
          ? `Your SharePoint needs to be connected again: ${data.reconnect_reason ?? 'the sign-in stopped working'}.`
          : 'Your SharePoint is not connected yet.'}{' '}
        Sign in once with your own Microsoft account: you then see the sites and folders you can open in SharePoint,
        nothing more, and nothing there is ever changed.
      </p>
      <Button asChild size="sm">
        <a href={connectUrl}>
          <Link2 aria-hidden />
          {data.needs_reconnect ? 'Connect my SharePoint again' : 'Connect my SharePoint'}
        </a>
      </Button>
    </div>
  )
}
