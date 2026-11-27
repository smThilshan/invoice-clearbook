import { CircleCheck, TriangleAlert } from 'lucide-react'
import { useState } from 'react'

import { useCancelSignIn, useChooseOrganisation, useHeldSignIn } from '@/api/queries'
import { ErrorAlert } from '@/components/ErrorAlert'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * Decision 110: the accounting system's login opens several organisations and the system does
 * not say which was meant (Zoho). Clearbook never guesses: the admin picks this company's
 * organisation from the ones the login opens, or cancels (the access is then revoked there).
 * One that another company already uses is marked, so a company is not connected to another's.
 */
export function ChooseOrganisation({ reference, onDone }: { reference: string; onDone: () => void }) {
  const held = useHeldSignIn(reference)
  const choose = useChooseOrganisation()
  const cancel = useCancelSignIn()
  const [picked, setPicked] = useState<string>()

  if (choose.isSuccess) {
    return (
      <Alert>
        <CircleCheck className="text-success" aria-hidden />
        <AlertTitle>Connected to {choose.data.provider_name}</AlertTitle>
        <AlertDescription>Organisation: {choose.data.organisation}. Sync it to bring in its accounts and outlets.</AlertDescription>
      </Alert>
    )
  }
  if (cancel.isSuccess) {
    return (
      <Alert>
        <AlertTitle>Not connected</AlertTitle>
        <AlertDescription>The sign-in was cancelled; its access was removed.</AlertDescription>
      </Alert>
    )
  }
  if (held.isPending) return <Skeleton className="h-40 w-full" />
  if (held.isError) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Not connected</AlertTitle>
        <AlertDescription>
          This sign-in is no longer waiting (used, cancelled or more than 10 minutes old). Connect again.
        </AlertDescription>
      </Alert>
    )
  }

  const { client_name: company, provider_name: system, organisations } = held.data
  const chosen = organisations.find((o) => o.organisation_id === picked)
  const busy = choose.isPending || cancel.isPending

  return (
    <Card role="region" aria-label="Choose the organisation" className="border-primary/40 shadow-sm">
      <CardHeader>
        <CardTitle>
          Choose the {system} organisation for {company}
        </CardTitle>
        <CardDescription>
          This {system} login opens {organisations.length} organisations. Clearbook never guesses: pick the one
          that belongs to {company}. Choose within 10 minutes.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <fieldset className="space-y-2">
          <legend className="sr-only">{system} organisations</legend>
          {organisations.map((o) => (
            <label
              key={o.organisation_id}
              className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-checked:border-primary has-checked:bg-primary/5"
            >
              <input
                type="radio"
                name="organisation"
                value={o.organisation_id}
                checked={picked === o.organisation_id}
                onChange={() => setPicked(o.organisation_id)}
                className="mt-1"
              />
              <span className="space-y-0.5">
                <span className="block font-medium">{o.name}</span>
                {o.connected_to.length > 0 && (
                  <span className="flex items-center gap-1 text-sm text-warning">
                    <TriangleAlert className="size-4" aria-hidden />
                    Already connected to {o.connected_to.join(', ')}
                  </span>
                )}
              </span>
            </label>
          ))}
        </fieldset>
        {chosen && chosen.connected_to.length > 0 && (
          <p role="note" className="mt-3 text-sm text-warning">
            {chosen.name} is already used by {chosen.connected_to.join(', ')}: only choose it if {company} really
            keeps its books there.
          </p>
        )}
        {choose.isError && <ErrorAlert title="Not connected" error={choose.error} />}
        {cancel.isError && <ErrorAlert title="Not cancelled" error={cancel.error} />}
      </CardContent>
      <CardFooter className="gap-2">
        <Button
          disabled={!chosen || busy}
          onClick={() => chosen && choose.mutate({ reference, organisationId: chosen.organisation_id }, { onSuccess: onDone })}
        >
          {choose.isPending ? 'Connecting…' : chosen ? `Connect ${chosen.name}` : 'Choose an organisation'}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => cancel.mutate(reference, { onSuccess: onDone })}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  )
}
