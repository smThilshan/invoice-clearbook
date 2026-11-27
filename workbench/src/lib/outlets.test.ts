import { describe, expect, it } from 'vitest'

import { outletInPaths } from './outlets'

const ROAST = [
  { code: 'o-dsp', name: 'Dubai Science Park' },
  { code: 'o-marina', name: 'Marina' },
  { code: 'o-catraz', name: 'Al Catraz' },
]

describe('the outlet a folder names (decision 108)', () => {
  it('finds the outlet in a SharePoint path, as ROAST files them', () => {
    const path = 'ROAST HUB / Documents / ROAST / OUTLETS / Dubai Science Park / Daily Records & Accounts / 2026 / February'
    expect(outletInPaths([path], ROAST)).toBe('o-dsp')
  })

  it('ignores upper and lower case, extra spaces, "_", "-" and "."', () => {
    expect(outletInPaths(['OUTLETS/MARINA/Feb'], ROAST)).toBe('o-marina')
    expect(outletInPaths(['OUTLETS/al  catraz/Feb'], ROAST)).toBe('o-catraz')
    expect(outletInPaths(['OUTLETS/Al_Catraz/Feb'], ROAST)).toBe('o-catraz')
    expect(outletInPaths(['Dubai-Science-Park/Feb'], ROAST)).toBe('o-dsp')
  })

  it('matches whole words only', () => {
    expect(outletInPaths(['Suppliers/Marinara Foods/inv.pdf'], ROAST)).toBeUndefined()
    expect(outletInPaths(['Catraz/inv.pdf'], ROAST)).toBeUndefined()  // a part of the name is not it
  })

  it('guesses nothing when no outlet or more than one is named', () => {
    expect(outletInPaths(['ROAST / 2026 / February'], ROAST)).toBeUndefined()
    expect(outletInPaths(['OUTLETS/Marina/a.pdf', 'OUTLETS/Al Catraz/b.pdf'], ROAST)).toBeUndefined()
    expect(outletInPaths([], ROAST)).toBeUndefined()
  })

  it('finds the outlet in the files chosen on this computer, all from one outlet', () => {
    expect(outletInPaths(['Marina/February/2/milk.pdf', 'Marina/February/3/bread.jpg'], ROAST)).toBe('o-marina')
  })
})
