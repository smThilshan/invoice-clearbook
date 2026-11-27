/** Decision 108: the outlet a run's folder names, as a suggestion on the Run screen. The
 * accountant can change it; the server checks the outlet again. */

type Named = { code: string; name: string }

/** Lower case, with "_", "-" and "." read as spaces and runs of spaces as one. */
function plain(text: string): string {
  return text.toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The one outlet whose name appears as whole words in the paths (any case): "OUTLETS/Marina/…"
 * gives Marina, never "Marinara". None or more than one named: undefined, nothing is guessed. */
export function outletInPaths(paths: string[], outlets: Named[]): string | undefined {
  const text = paths.map(plain).join(' / ')
  const named = outlets.filter((outlet) => {
    const name = plain(outlet.name)
    return name !== '' && new RegExp(`(^|[^a-z0-9])${escaped(name)}($|[^a-z0-9])`).test(text)
  })
  return named.length === 1 ? named[0]?.code : undefined
}
