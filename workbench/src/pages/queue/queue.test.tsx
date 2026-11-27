import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { DocumentSummary, QueuePage, Readiness } from '@/api/client'
import { mockApi, renderApp, reply } from '@/test/render'

const READY: Readiness = { status: 'ok', database: 'ok', redis: 'ok', model: 'ok' }
const CLIENTS = [
  { client_id: 'cafe-al-noor', name: 'Cafe Al Noor' },
  { client_id: 'spice-route', name: 'Spice Route' },
]
const RUN_ID = '6f1c2b0e-0000-4000-8000-000000000001'

function doc(id: string, changes: Partial<DocumentSummary> = {}): DocumentSummary {
  return {
    document_id: id,
    client_id: 'cafe-al-noor',
    run_id: RUN_ID,
    file: `${id}.pdf`,
    folder: 'October 2026/21',
    status: 'IN_REVIEW',
    queue: 'READY',
    document_type: 'BILL',
    vendor_name: 'Fresh Farms Trading LLC',
    invoice_number: `INV-${id}`,
    invoice_date: '2026-10-15',
    total: '1050.00',
    currency: 'AED',
    errors: 0,
    warnings: 0,
    created_at: '2026-10-21T08:00:00Z',
    sending: null,
    external_url: null,
    not_sent: null,
    ...changes,
  }
}

const PAGE: QueuePage = {
  total: 3,
  limit: 20,
  offset: 0,
  counts: { EXCEPTION: 1, CHECK: 1, READY: 1 },
  oldest: {},
  processing: 0,
  stopped: 0,
  stopped_run_id: null,
  sending_counts: { waiting: 1, failed: 2, posted: 5, not_sent: 0 },
  documents: [
    doc('d1', { queue: 'EXCEPTION', errors: 2, warnings: 1, total: '1234567.5' }),
    doc('d2', { queue: 'CHECK', warnings: 1, vendor_name: null }),
    doc('d3'),
  ],
}

const realFetch = globalThis.fetch

beforeEach(() => localStorage.clear())
afterEach(() => {
  globalThis.fetch = realFetch
})

const FOLDERS = [
  { folder: 'October 2026/21', last_run: '2026-10-21T08:00:00Z', in_review: 3 },
  { folder: 'April', last_run: '2026-10-20T08:00:00Z', in_review: 1 },
]  // prettier-ignore

function backend(queue: unknown = PAGE) {
  return mockApi({
    '/health/ready': READY,
    '/clients': CLIENTS,
    '/clients/cafe-al-noor/run-folders': FOLDERS,
    '/clients/spice-route/run-folders': [],
    '/documents': queue,
  })
}

function queueCalls(api: { calls: string[] }) {
  return api.calls
    .filter((call) => call.startsWith('GET /documents?'))
    .map((call) => Object.fromEntries(new URLSearchParams(call.split('?')[1])))
}

describe('review queue', () => {
  it('asks for a client first', async () => {
    const api = backend()
    renderApp('/queue')

    expect(await screen.findByText('Choose an organization or business to see its documents.')).toBeInTheDocument()
    expect(queueCalls(api)).toEqual([])
  })

  it('lists the documents in the order the server gives, with category and issues', async () => {
    const api = backend()
    renderApp('/queue?client=cafe-al-noor')

    const table = await screen.findByRole('table', { name: 'Documents' })
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent)).toEqual([
      'Exception', 'Check', 'Ready',
    ])  // prettier-ignore
    expect(rows[0]).toHaveTextContent('AED 1,234,567.5') // exact text, separators only
    expect(rows[0]).toHaveTextContent('2 errors1 warning')
    expect(rows[0]).toHaveTextContent('15 Oct 2026')
    expect(rows[0]).toHaveTextContent('Bill · October 2026/21 / d1.pdf') // type, folder and file
    expect(rows[1]).toHaveTextContent('Supplier not read')
    expect(rows[2]).toHaveTextContent('None') // no issues
    expect(screen.getByText('1–3 of 3')).toBeInTheDocument()
    expect(queueCalls(api)[0]).toEqual({
      client_id: 'cafe-al-noor', status: 'IN_REVIEW', limit: '20', offset: '0',
    })  // prettier-ignore
  })

  it('filters by category and parked list, kept in the address', async () => {
    const api = backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor')

    await screen.findByRole('table', { name: 'Documents' })
    const categories = screen.getByRole('group', { name: 'Category' })
    await user.click(within(categories).getByRole('button', { name: /^Exception/ }))
    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&queue=EXCEPTION'))
    await user.click(screen.getByRole('button', { name: 'Parked (not postable)' }))

    await waitFor(() =>
      expect(queueCalls(api).at(-1)).toMatchObject({ queue: 'EXCEPTION', status: 'NON_POSTABLE' }),
    )
    expect(within(categories).getByRole('button', { name: /^Exception/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('filters by category from the overview cards too, and a second click shows all again', async () => {
    const api = backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor')

    const overview = await screen.findByRole('region', { name: 'Queue overview' })
    const card = within(overview).getByRole('button', { name: /^Exception/ })
    await user.click(card)

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&queue=EXCEPTION'))
    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ queue: 'EXCEPTION' }))
    expect(within(overview).getByRole('button', { name: /^Exception/ })).toHaveAttribute('aria-pressed', 'true')
    await user.click(within(overview).getByRole('button', { name: /^Exception/ }))
    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor'))
  })

  it('shows one folder when coming from the run screen, and can show all again', async () => {
    const api = backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor&folder=October+2026%2F21')

    await screen.findByRole('table', { name: 'Documents' })
    expect(queueCalls(api)[0]).toMatchObject({ folder: 'October 2026/21' })
    expect(screen.getByRole('note', { name: 'Folder shown' })).toHaveTextContent('Showing only October 2026/21')
    const folder = screen.getByRole('combobox', { name: 'Folder' })
    await waitFor(() => expect(folder).toHaveTextContent('October 2026/21 · 3 in review'))
    await user.click(screen.getByRole('button', { name: 'Show all folders' }))

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&folder='))
    expect(queueCalls(api).at(-1)).not.toHaveProperty('folder')
    expect(screen.queryByRole('note', { name: 'Folder shown' })).not.toBeInTheDocument()
    expect(localStorage.getItem('clearbook.lastFolder.cafe-al-noor')).toBe('') // all, remembered
  })

  it('picks a folder, remembered for the client', async () => {
    const api = backend()
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor')

    await user.click(await screen.findByRole('combobox', { name: 'Folder' }))
    await user.click(await screen.findByRole('option', { name: /^April · 1 in review/ }))

    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ folder: 'April' }))
    expect(localStorage.getItem('clearbook.lastFolder.cafe-al-noor')).toBe('April')
  })

  it('opens on the folder chosen last, here the folder of the last run', async () => {
    localStorage.setItem('clearbook.lastFolder.cafe-al-noor', 'October 2026/21')
    const api = backend()
    renderApp('/queue?client=cafe-al-noor')

    expect(await screen.findByRole('note', { name: 'Folder shown' })).toHaveTextContent('October 2026/21')
    expect(queueCalls(api).every((call) => call.folder === 'October 2026/21')).toBe(true) // never all first
  })

  it('still opens an older link to one run, whatever folder was chosen last', async () => {
    localStorage.setItem('clearbook.lastFolder.cafe-al-noor', 'April')
    const api = backend()
    renderApp(`/queue?client=cafe-al-noor&run=${RUN_ID}`)

    expect(await screen.findByRole('note', { name: 'Folder shown' })).toHaveTextContent('one run')
    expect(queueCalls(api)[0]).toMatchObject({ run_id: RUN_ID })
    expect(queueCalls(api)[0]).not.toHaveProperty('folder')
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveTextContent('One run (from a link)')
  })

  it('pages through long queues', async () => {
    const api = backend((request: Request) => {
      const offset = Number(new URL(request.url).searchParams.get('offset'))
      return { ...PAGE, total: 50, offset, documents: [doc(`p${offset}`)] }
    })
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor')

    expect(await screen.findByText('1–20 of 50')).toBeInTheDocument() // 20 a page
    expect(screen.getByRole('button', { name: /previous/i })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: /next/i }))
    await user.click(await screen.findByRole('button', { name: /next/i }))

    expect(await screen.findByText('41–50 of 50')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /next/i })).toBeDisabled()
    expect(queueCalls(api).at(-1)).toMatchObject({ limit: '20', offset: '40' })
  })

  it('remembers the last client on this computer', async () => {
    backend()
    const user = userEvent.setup()
    renderApp('/queue')

    await user.click(await screen.findByRole('combobox', { name: 'Organization or Business' }))
    await user.click(await screen.findByRole('option', { name: 'Spice Route' }))
    await screen.findByRole('table', { name: 'Documents' })

    expect(localStorage.getItem('clearbook.lastClient')).toBe('spice-route')
  })

  it('opens a remembered client straight away (also one remembered under the old name)', async () => {
    localStorage.setItem('clearbook.lastRestaurant', 'spice-route')
    const api = backend()
    renderApp('/queue')

    await screen.findByRole('table', { name: 'Documents' })
    expect(queueCalls(api)[0]).toMatchObject({ client_id: 'spice-route' })
  })

  it('opens a document from its row', async () => {
    backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor')

    const table = await screen.findByRole('table', { name: 'Documents' })
    await user.click(within(table).getAllByRole('row')[3]!.querySelector('td')!)

    await waitFor(() => expect(router.state.location.pathname).toBe('/documents/d3'))
    expect(router.state.location.state).toEqual({
      from: '/queue?client=cafe-al-noor', ids: ['d1', 'd2', 'd3'],
    })  // prettier-ignore
    expect(await screen.findByText('This document could not be loaded')).toBeInTheDocument()
  })

  it('shows Ready, Check, then Exception, each with how long its oldest has waited', async () => {
    const twelveDaysAgo = new Date(Date.now() - 12.5 * 86_400_000).toISOString()
    backend({ ...PAGE, oldest: { EXCEPTION: twelveDaysAgo, READY: new Date().toISOString() } })
    renderApp('/queue?client=cafe-al-noor')

    const overview = await screen.findByRole('region', { name: 'Queue overview' })
    const cards = within(overview).getAllByRole('button')
    expect(cards.map((card) => card.textContent?.split(/\d/)[0])).toEqual(['Ready', 'Check', 'Exception'])
    expect(cards[0]).toHaveTextContent('oldest today')
    expect(cards[1]).not.toHaveTextContent('oldest')
    expect(cards[2]).toHaveTextContent('oldest 12 days')
    const filter = within(screen.getByRole('group', { name: 'Category' })).getAllByRole('button')
    expect(filter.map((b) => b.textContent?.replace(/\d+/g, ''))).toEqual(['All', 'Ready', 'Check', 'Exception'])
  })

  it('says when there is nothing to review, and how to get documents', async () => {
    backend({ ...PAGE, total: 0, documents: [], counts: {} })
    renderApp('/queue?client=cafe-al-noor')

    expect(await screen.findByText('Nothing to review.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Start a run' })).toHaveAttribute('href', '/run')
  })

  it('shows how many documents each category holds', async () => {
    backend({ ...PAGE, counts: { EXCEPTION: 3, CHECK: 4 } })
    renderApp('/queue?client=cafe-al-noor')

    await screen.findByRole('table', { name: 'Documents' })
    const categories = screen.getByRole('group', { name: 'Category' })
    expect(within(categories).getByRole('button', { name: /^All/ })).toHaveTextContent('All7')
    expect(within(categories).getByRole('button', { name: /^Exception/ })).toHaveTextContent('Exception3')
    expect(within(categories).getByRole('button', { name: /^Ready/ })).toHaveTextContent('Ready0')
  })

  it('searches by supplier or number, kept in the address', async () => {
    const api = backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor')

    await user.type(await screen.findByRole('searchbox', { name: 'Search' }), 'fresh')

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&q=fresh'))
    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ search: 'fresh' }))
  })

  it('says what is still being processed, and offers to clear filters that match nothing', async () => {
    backend({ ...PAGE, total: 0, documents: [], counts: {}, processing: 2 })
    const user = userEvent.setup()
    const router = renderApp(`/queue?client=cafe-al-noor&queue=READY&run=${RUN_ID}`)

    expect(await screen.findByRole('note', { name: 'Still processing' })).toHaveTextContent(
      '2 documents are still being processed',
    )
    expect(screen.getByRole('link', { name: 'See progress' })).toHaveAttribute('href', `/run/${RUN_ID}`)
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&folder='))
  })

  it('says which documents wait for a stopped run, with no spinner', async () => {
    backend({ ...PAGE, processing: 0, stopped: 2, stopped_run_id: RUN_ID })
    renderApp('/queue?client=cafe-al-noor')

    expect(await screen.findByRole('note', { name: 'Run stopped' })).toHaveTextContent(
      '2 documents were not finished because the run was stopped',
    )
    expect(screen.getByRole('link', { name: 'Open the run to resume' })).toHaveAttribute('href', `/run/${RUN_ID}`)
    expect(screen.queryByRole('note', { name: 'Still processing' })).not.toBeInTheDocument()
  })

  it('says why the queue could not be loaded', async () => {
    backend(reply(404, { detail: 'organization or business not found' }))
    renderApp('/queue?client=gone')

    expect(await screen.findByText('The queue could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('organization or business not found')).toBeInTheDocument()
  })
})

describe('approved documents (decision 70)', () => {
  const XERO_STATUS = { provider_name: 'Xero' }
  const SENT: QueuePage = {
    ...PAGE, total: 2, counts: {},
    documents: [
      doc('p1', { status: 'POSTED', sending: { state: 'posted', reason: null, next_try_at: null,
                  can_send_back: false, as_expense: false },
                  external_url: 'https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=bill-1' }),
      doc('f1', { status: 'POSTING', sending: { state: 'failed', reason: 'made-up error',
                  next_try_at: null, can_send_back: true, as_expense: false } }),
    ],
  }  // prettier-ignore

  it('lists where each one is, links the posted one, and counts what could not be sent', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': CLIENTS, '/clients/cafe-al-noor/run-folders': FOLDERS,
      '/clients/cafe-al-noor/accounting': XERO_STATUS, '/documents': SENT,
    })  // prettier-ignore
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor')

    const sent = await screen.findByRole('group', { name: 'Sent' })
    await waitFor(() =>
      expect(within(sent).getByRole('button', { name: /^Could not send/ })).toHaveTextContent('Could not send2'),
    )
    await user.click(within(sent).getByRole('button', { name: /^Posted/ }))

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&sending=posted&folder='))
    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ sending: 'posted' }))
    expect(screen.queryByRole('group', { name: 'Category' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Queue overview' })).not.toBeInTheDocument()
    const [posted, failed] = screen.getAllByRole('row').slice(1) as [HTMLElement, HTMLElement]
    expect(await within(posted).findByRole('link', { name: 'Open in Xero' })).toHaveAttribute(
      'href', 'https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=bill-1',
    )  // prettier-ignore
    expect(failed).toHaveTextContent('Could not send')
    expect(failed).toHaveTextContent('made-up error')
  })

  it('shows everything sent for the company from Posted, even when one folder was shown', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': CLIENTS, '/clients/cafe-al-noor/run-folders': FOLDERS,
      '/clients/cafe-al-noor/accounting': XERO_STATUS, '/documents': SENT,
    })  // prettier-ignore
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor&folder=October+2026%2F21')
    expect(await screen.findByRole('note', { name: 'Folder shown' })).toHaveTextContent('Showing only October 2026/21')

    await user.click(within(await screen.findByRole('group', { name: 'Sent' })).getByRole('button', { name: /^Posted/ }))

    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ sending: 'posted' }))
    expect(queueCalls(api).at(-1)).not.toHaveProperty('folder')
    expect(screen.queryByRole('note', { name: 'Folder shown' })).not.toBeInTheDocument()
    expect(localStorage.getItem('clearbook.lastFolder.cafe-al-noor')).not.toBe('') // the review folder is kept
    await user.click(within(screen.getByRole('group', { name: 'Sent' })).getByRole('button', { name: /^Could not send/ }))
    expect(router.state.location.search).toContain('sending=failed')
  })

  it('keeps the folder for the other lists of approved documents', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': CLIENTS, '/clients/cafe-al-noor/run-folders': FOLDERS,
      '/clients/cafe-al-noor/accounting': XERO_STATUS, '/documents': SENT,
    })  // prettier-ignore
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor&folder=October+2026%2F21')

    await user.click(within(await screen.findByRole('group', { name: 'Sent' })).getByRole('button', { name: /^Could not send/ }))

    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ sending: 'failed', folder: 'October 2026/21' }))
    expect(screen.getByRole('note', { name: 'Folder shown' })).toBeInTheDocument()
  })

  const REASON = 'Not sent to Xero: bill 108 from this supplier is already in Xero (submitted)'
  const CAME_BACK: QueuePage = {
    ...PAGE,
    sending_counts: { waiting: 0, failed: 0, posted: 5, not_sent: 1 },
    documents: [doc('n1', { not_sent: REASON }), ...PAGE.documents],
  }

  it('shows what came back not sent on top, in red with its reason, not as Ready', async () => {
    mockApi({
      '/health/ready': READY, '/clients': CLIENTS, '/clients/cafe-al-noor/run-folders': FOLDERS,
      '/clients/cafe-al-noor/accounting': XERO_STATUS, '/documents': CAME_BACK,
    })  // prettier-ignore
    renderApp('/queue?client=cafe-al-noor')

    await screen.findByRole('table', { name: 'Documents' })
    const [first, second] = screen.getAllByRole('row').slice(1) as [HTMLElement, HTMLElement]
    expect(within(first).getByText('Not sent')).toBeInTheDocument()
    expect(within(first).queryByText('Ready')).not.toBeInTheDocument()
    expect(within(first).getByText(REASON)).toBeInTheDocument()
    expect(within(second).queryByText('Not sent')).not.toBeInTheDocument()
    expect(within(second).getByText('Exception')).toBeInTheDocument()
  })

  it('lists only what came back not sent, with their issues, from its count', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': CLIENTS, '/clients/cafe-al-noor/run-folders': FOLDERS,
      '/clients/cafe-al-noor/accounting': XERO_STATUS, '/documents': CAME_BACK,
    })  // prettier-ignore
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor')

    const sent = await screen.findByRole('group', { name: 'Sent' })
    const notSent = await within(sent).findByRole('button', { name: /^Not sent/ })
    expect(notSent).toHaveTextContent('Not sent1')
    await user.click(notSent)

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor&sending=not_sent'))
    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ sending: 'not_sent' }))
    expect(screen.getByRole('columnheader', { name: 'Issues' })).toBeInTheDocument()
  })

  it('shows no Not sent button when nothing came back', async () => {
    backend()
    renderApp('/queue?client=cafe-al-noor')

    const sent = await screen.findByRole('group', { name: 'Sent' })
    await within(sent).findByRole('button', { name: /^Posted/ })
    expect(within(sent).queryByRole('button', { name: /^Not sent/ })).not.toBeInTheDocument()
  })

  it('goes back to the documents in review from a list of sent ones', async () => {
    const api = backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor&sending=failed')

    await screen.findByRole('table', { name: 'Documents' })
    expect(queueCalls(api)[0]).toMatchObject({ sending: 'failed' })
    await user.click(screen.getByRole('button', { name: 'In review' }))

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe-al-noor'))
    expect(screen.getByRole('group', { name: 'Category' })).toBeInTheDocument()
  })
})

describe('approved, not sent: Send and Undo (decision 98)', () => {
  const held = (id: string, changes: Partial<DocumentSummary> = {}) =>
    doc(id, { status: 'APPROVED', sending: { state: 'held', reason: null, next_try_at: null,
             can_send_back: false, as_expense: false }, ...changes })  // prettier-ignore
  const HELD: QueuePage = {
    ...PAGE, total: 3, counts: {},
    sending_counts: { held: 3, waiting: 0, failed: 0, posted: 0, not_sent: 0 },
    documents: [
      held('h1', { total: '1050.00' }),
      held('h2', { total: '20.5', sending: { state: 'held', reason: null, next_try_at: null,
                   can_send_back: false, as_expense: true } }),
      held('h3', { total: '7.25', currency: 'USD' }),
    ],
  }  // prettier-ignore

  function backend(extra: Record<string, unknown> = {}) {
    return mockApi({
      '/health/ready': READY, '/clients': CLIENTS, '/clients/cafe-al-noor/run-folders': FOLDERS,
      '/clients/cafe-al-noor/accounting': { provider_name: 'Xero' }, '/documents': HELD,
      'POST /clients/cafe-al-noor/accounting/send': { sent: 2, not_waiting: 0 }, ...extra,
    })  // prettier-ignore
  }

  it('always offers the Approved list, and opens it', async () => {
    const api = backend({ '/documents': { ...PAGE, sending_counts: { held: 0, waiting: 0, failed: 0, posted: 0, not_sent: 0 } } })
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor')

    const sent = await screen.findByRole('group', { name: 'Sent' })
    const list = await within(sent).findByRole('button', { name: /^Approved/ })
    expect(list).toHaveTextContent('Approved0') // even with nothing waiting
    await user.click(list)

    await waitFor(() => expect(queueCalls(api).at(-1)).toMatchObject({ sending: 'held' }))
  })

  it('sends the ticked documents, after showing how many and how much', async () => {
    const api = backend()
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor&sending=held')

    expect(await screen.findByRole('region', { name: 'Send' })).toHaveTextContent('Send one from its row, tick several, or send all.')
    const [first, second] = await screen.findAllByRole('checkbox', { name: 'Choose Fresh Farms Trading LLC' })
    await user.click(first!)
    await user.click(second!)
    await user.click(screen.getByRole('button', { name: 'Send ticked (2)' }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Send 2 documents to Xero?')
    expect(dialog).toHaveTextContent('Total AED 1,070.50.') // exact: 1050.00 + 20.5
    expect(dialog).toHaveTextContent('1 of them is expenses: final in Xero at once, with no draft.')
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() =>
      expect(api.bodies['POST /clients/cafe-al-noor/accounting/send']).toEqual({ document_ids: ['h1', 'h2'] }),
    )
    expect(await screen.findByText('2 documents on the way to Xero.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('sends all of them, saying how many it saw, on every page', async () => {
    const api = backend()
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor&sending=held')

    await user.click(await screen.findByRole('button', { name: 'Send all (3)' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Send all 3 approved documents to Xero?')
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(api.bodies['POST /clients/cafe-al-noor/accounting/send']).toEqual({ all_waiting: 3 }))
  })

  it('says so when more were approved meanwhile, and sends nothing', async () => {
    backend({ 'POST /clients/cafe-al-noor/accounting/send': reply(409, {
      detail: '4 approved documents wait for Send now, not 3: check the list again, then send' }) })  // prettier-ignore
    const user = userEvent.setup()
    renderApp('/queue?client=cafe-al-noor&sending=held')

    await user.click(await screen.findByRole('button', { name: 'Send all (3)' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))

    expect(await screen.findByRole('dialog')).toHaveTextContent('4 approved documents wait for Send now, not 3')
  })

  it('sends one from its row, without opening the document', async () => {
    const api = backend()
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor&sending=held')

    const [first] = (await screen.findAllByRole('button', { name: 'Send' })) as [HTMLElement]
    await user.click(first)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Send 1 document to Xero?')
    expect(dialog).toHaveTextContent('Total AED 1,050.00.')
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(api.bodies['POST /clients/cafe-al-noor/accounting/send']).toEqual({ document_ids: ['h1'] }))
    expect(router.state.location.pathname).toBe('/queue')
  })

  it('takes an approval back from its row, without opening the document', async () => {
    const api = backend({ 'POST /documents/h1/undo-approval': doc('h1') })
    const user = userEvent.setup()
    const router = renderApp('/queue?client=cafe-al-noor&sending=held')

    const [first] = (await screen.findAllByRole('button', { name: 'Undo approval' })) as [HTMLElement]
    await user.click(first)

    await waitFor(() => expect(api.calls).toContain('POST /documents/h1/undo-approval'))
    expect(router.state.location.pathname).toBe('/queue')
  })
})
