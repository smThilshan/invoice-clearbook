import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CodingOptions, DocumentDetail, Readiness } from '@/api/client'
import { type FakeApi, mockApi, renderApp, reply } from '@/test/render'

const READY: Readiness = { status: 'ok', database: 'ok', redis: 'ok', model: 'ok' }
const ID = 'doc-1'
const PRINTED_TRN = '100111222333003'

function detail(changes: Partial<DocumentDetail> = {}): DocumentDetail {
  return {
    document_id: ID,
    client_id: 'cafe',
    run_id: 'run-1',
    file: 'inv-1.pdf',
    status: 'IN_REVIEW',
    queue: 'EXCEPTION',
    document_type: 'BILL',
    vendor_name: 'Fresh Farms Trading LLC',
    invoice_number: 'INV-291',
    invoice_date: '2026-05-04',
    total: '1050.00',
    currency: 'AED',
    errors: 1,
    warnings: 1,
    created_at: '2026-10-21T08:00:00Z',
    source_path: 'May/May 4/inv-1.pdf',
    mime_type: 'application/pdf',
    folder_date: '2026-05-04',
    page_count: 2,
    invoice: {
      document_type: 'BILL',
      vendor_name: 'Fresh Farms Trading LLC',
      vendor_trn: '100444555666003',
      invoice_number: 'INV-291',
      invoice_date: '2026-05-04',
      due_date: null,
      currency: 'AED',
      amount_type: 'EXCLUSIVE',
      subtotal: '1000.00',
      vat: '50.00',
      total: '1050.00',
      recipient_name: 'Cafe Example',
      recipient_trn: '100444555666003',
      po_number: null,
      original_invoice_ref: null,
      lines: [
        { description: 'Milk', qty: '10', unit_price: '60.00', amount: '600.00',
          account_code: '5000', tax_type: 'STANDARD_5' },
        { description: 'Cheese', qty: null, unit_price: null, amount: '400.00',
          account_code: null, tax_type: 'STANDARD_5' },
      ],
      evidence: {},
    },
    issues: [
      { code: 'trn_differs_from_printed', severity: 'ERROR', field: 'vendor_trn',
        message: `The supplier VAT registration no printed on the document is ${PRINTED_TRN}, not 100444555666003.`,
        suggestion: PRINTED_TRN },
      { code: 'type_maybe_receipt', severity: 'WARNING', field: 'document_type',
        message: 'Read as a bill to pay, but the document shows a payment.', suggestion: null },
      { code: 'photo_poor', severity: 'WARNING', field: null,
        message: 'Page 1 looks blurry: values may be misread.', suggestion: null },
      { code: 'account_missing', severity: 'ERROR', field: 'lines[1].account_code',
        message: 'Choose an account for this line.', suggestion: null },
    ],
    coding: [
      { line: 0, account_code: '5000', account_source: 'model' },
      { line: 1, account_code: null, account_source: 'none' },
    ],
    verified_fields: ['invoice_date'],
    contact_id: null,
    failure_reason: null,
    cleaned_descriptions: 0,
    repaired_unit_prices: 0,
    cleared_vat: null,
    history: [],
    approved_by: null,
    sent_by: null,
    sending: null,
    updated_at: '2026-10-21T08:01:00Z',
    corrections: [],
    ...changes,
  } as DocumentDetail
}

const OPTIONS: CodingOptions = {
  accounts: [
    { code: '5000', name: 'Food Cost', account_class: 'EXPENSE', label: '5000 Food Cost', group: 'Cost Of Goods Sold' },
    { code: '5010', name: 'Beverage Cost', account_class: 'EXPENSE', label: '5010 Beverage Cost', group: 'Cost Of Goods Sold' },
    { code: '1579923000000000400', name: 'Office Supplies', account_class: 'EXPENSE', label: 'Office Supplies', group: 'Expense' },
    { code: '1579923000000000500', name: 'Provision for Grease Trap', account_class: 'LIABILITY', label: 'Provision for Grease Trap', group: 'Other Current Liability' },
  ],
  tax_types: [
    { tax_type: 'STANDARD_5', code: 'STD5' },
    { tax_type: 'ZERO', code: 'ZERO' },
  ],
  paid_through: [],
  outlets: [],
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

function backend(document = detail(), saved = detail({ queue: 'READY', errors: 0, warnings: 0,
  issues: [], updated_at: '2026-10-21T08:02:00Z' })): FakeApi {  // prettier-ignore
  return mockApi({
    '/health/ready': READY,
    '/clients': [],
    [`/documents/${ID}`]: document,
    [`PATCH /documents/${ID}`]: saved,
    '/clients/cafe/coding-options': OPTIONS,
  })
}

async function open(api = backend()) {
  renderApp(`/documents/${ID}`)
  await screen.findByRole('form', { name: 'Review' })
  return api
}

function sent(api: FakeApi) {
  return api.bodies[`PATCH /documents/${ID}`] as { invoice: Record<string, unknown>; confirmed: string[] }
}

describe('review screen', () => {
  it('shows the page and the extracted values with their issues', async () => {
    await open()

    expect(screen.getByRole('img', { name: 'Page 1 of the document' })).toHaveAttribute(
      'src', `/api/documents/${ID}/pages/1/image`,
    )  // prettier-ignore
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument()
    expect(screen.getByLabelText('Supplier')).toHaveValue('Fresh Farms Trading LLC')
    expect(screen.getByLabelText('Total')).toHaveValue('1050.00')
    expect(screen.getByLabelText('Supplier VAT registration no')).toHaveAttribute('aria-invalid', 'true')
    const summary = screen.getByRole('region', { name: 'Document issues' })
    expect(within(summary).getByText(/supplier VAT registration no printed on the document is/))
      .toBeInTheDocument()  // also under the field itself
    expect(within(screen.getByRole('region', { name: 'Document issues' })).getByText(/looks blurry/))
      .toBeInTheDocument()
    expect(screen.getByText('Checked')).toBeInTheDocument() // invoice_date already verified
    expect(within(screen.getByRole('listitem', { name: 'Line 2' })).getByText('Choose an account for this line.'))
      .toBeInTheDocument()
  })

  it('adds charges printed outside the lines as lines, with the subtotal, in one click', async () => {
    const charged = detail({
      invoice: { ...detail().invoice!, total: '1065.99' },
      issues: [{ code: 'total_has_charges', severity: 'ERROR', field: 'total',
        message: 'The total includes charge printed outside the lines: Delivery charge 15.99.',
        suggestion: null, charges: [{ label: 'Delivery charge', amount: '15.99' }] }],
    })  // prettier-ignore
    const api = await open(backend(charged))
    const user = userEvent.setup()

    const note = screen.getByRole('note', { name: 'Charges outside the lines' })
    expect(note).toHaveTextContent('Delivery charge 15.99')
    await user.click(within(note).getByRole('button', { name: 'Add it as lines' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    const lines = sent(api).invoice.lines as { description: string; amount: string }[]
    expect(lines.at(-1)).toMatchObject({ description: 'Delivery charge', amount: '15.99' })
    expect(sent(api).invoice.subtotal).toBe('1015.99')
    expect(screen.queryByRole('note', { name: 'Charges outside the lines' })).not.toBeInTheDocument()
  })

  it('lists every issue at the top and jumps to its field', async () => {
    await open()
    const user = userEvent.setup()

    const summary = screen.getByRole('region', { name: 'Document issues' })
    expect(summary).toHaveTextContent('2 errors · 2 warnings')
    await user.click(within(summary).getByText('Supplier VAT registration no:'))

    expect(screen.getByLabelText('Supplier VAT registration no')).toHaveFocus()
  })

  it('goes back to the list it was opened from', async () => {
    backend()
    const user = userEvent.setup()
    const router = renderApp(`/documents/${ID}`, { from: '/queue?client=cafe&queue=EXCEPTION', ids: [ID] })

    await user.click(await screen.findByRole('button', { name: 'Back' }))

    await waitFor(() => expect(router.state.location.search).toBe('?client=cafe&queue=EXCEPTION'))
  })

  it('shows the folder the file came from and its date at the top', async () => {
    await open()

    expect(screen.getByLabelText('Folder')).toHaveTextContent(
      'Folder: May / May 4 · Folder date 4 May 2026',
    )
  })

  it('shows the amounts under the lines, as on the paper and in the accounting system', async () => {
    await open()

    const after = (a: HTMLElement, b: HTMLElement) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING)
    const [firstLine] = screen.getAllByLabelText('Description')
    expect(after(screen.getByLabelText('Supplier'), firstLine!)).toBe(false)
    expect(after(screen.getByLabelText('Subtotal'), firstLine!)).toBe(true)
    expect(after(screen.getByLabelText('Currency'), firstLine!)).toBe(true)
  })

  it('names the line columns once above the lines', async () => {
    await open()

    const lines = screen.getByRole('region', { name: 'Lines' })
    for (const heading of ['Description', 'Qty', 'Unit price', 'Amount']) {
      expect(within(lines).getByText(heading, { selector: 'span' })).toBeInTheDocument()
    }
  })

  it('pages through the document', async () => {
    const user = userEvent.setup()
    await open()

    await user.click(screen.getByRole('button', { name: 'Next page' }))

    expect(screen.getByRole('img', { name: 'Page 2 of the document' })).toHaveAttribute(
      'src', `/api/documents/${ID}/pages/2/image`,
    )  // prettier-ignore
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
  })

  it('offers the printed TRN and sends it, with the fields ticked as checked', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: `Use printed value ${PRINTED_TRN}` }))
    await user.click(screen.getByRole('checkbox', { name: 'Supplier VAT registration no checked against the original' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice.vendor_trn).toBe(PRINTED_TRN)
    expect(sent(api).confirmed).toEqual(['vendor_trn'])
    expect(await screen.findByRole('status')).toHaveTextContent('Saved and checked again: now Ready')
  })

  it('offers the VAT type the amounts show and sends it', async () => {
    const vatType = detail({
      invoice: { ...detail().invoice!, amount_type: 'INCLUSIVE' },
      issues: [{ code: 'vat_type_mismatch', severity: 'WARNING', field: 'amount_type',
        message: 'The lines plus VAT add up to the total, so the line amounts are before VAT.',
        suggestion: 'EXCLUSIVE' }],
    })  // prettier-ignore
    const api = await open(backend(vatType))
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Use: VAT added on top' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice.amount_type).toBe('EXCLUSIVE')
  })

  it('lets a likely VAT type be confirmed as it is (decision 84)', async () => {
    const likely = detail({
      invoice: { ...detail().invoice!, amount_type: 'INCLUSIVE' },
      issues: [{ code: 'vat_type_likely', severity: 'WARNING', field: 'amount_type',
        message: "VAT included was chosen because this supplier's earlier documents show it.",
        suggestion: null }],
    })  // prettier-ignore
    const api = await open(backend(likely))
    const user = userEvent.setup()

    await user.click(screen.getByRole('checkbox', { name: 'Amounts are checked against the original' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).confirmed).toEqual(['amount_type'])
    expect(sent(api).invoice.amount_type).toBe('INCLUSIVE')
  })

  it('offers the other reading of a date read month first, and sends it (decision 85)', async () => {
    const resolved = detail({
      invoice: { ...detail().invoice!, invoice_date: '2026-03-12' },
      issues: [{ code: 'date_resolved', severity: 'WARNING', field: 'invoice_date',
        message: 'Date 12 Mar 2026: read month first. Check it against the document.',
        suggestion: '2026-12-03' }],
    })  // prettier-ignore
    const api = await open(backend(resolved))
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Use printed value 3 Dec 2026' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice.invoice_date).toBe('2026-12-03')
  })

  it('shows and takes dates day/month/year on every computer, and sends the same date', async () => {
    const api = await open()
    const user = userEvent.setup()
    const date = screen.getByLabelText('Date')
    expect(date).toHaveValue('04/05/2026') // 4 May, never 05/04
    expect(within(document.querySelector('[data-field="invoice_date"]')!).getByText('4 May 2026'))
      .toBeInTheDocument()

    await user.clear(date)
    await user.type(date, '10/11/2026')
    expect(within(document.querySelector('[data-field="invoice_date"]')!).getByText('10 Nov 2026'))
      .toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice.invoice_date).toBe('2026-11-10')
  })

  it('takes a date picked from the calendar', async () => {
    const api = await open()
    const user = userEvent.setup()

    fireEvent.change(screen.getByTestId('field-due_date-calendar'), { target: { value: '2026-10-17' } })
    expect(screen.getByLabelText('Due date')).toHaveValue('17/10/2026')
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice.due_date).toBe('2026-10-17')
  })

  it('flags a date that does not exist and never saves it', async () => {
    const api = await open()
    const user = userEvent.setup()
    const date = screen.getByLabelText('Date')

    await user.clear(date)
    await user.type(date, '31/02/2026')
    await user.tab()
    expect(screen.getByText('Not a date: write day/month/year, for example 17/10/2026.')).toBeInTheDocument()
    expect(date).toHaveAttribute('aria-invalid', 'true')
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent(api)).toBeUndefined()
  })

  it('says when the VAT the AI read was cleared on a document that is no tax invoice', async () => {
    await open(backend(detail({ invoice: { ...detail().invoice!, vat: null }, cleared_vat: '2.97' })))

    expect(within(document.querySelector('[data-field="vat"]')!).getByText(/AI read: 2\.97\. Cleared/))
      .toBeInTheDocument()
  })

  it('works out the subtotal from the total and the VAT; it is never typed (decision 81)', async () => {
    const api = await open()
    const user = userEvent.setup()
    const subtotal = screen.getByLabelText('Subtotal')
    expect(subtotal).toHaveAttribute('readonly')

    await user.clear(screen.getByLabelText('Total'))
    await user.type(screen.getByLabelText('Total'), '14.39')
    await user.clear(screen.getByLabelText('VAT'))
    await user.type(screen.getByLabelText('VAT'), '.69')

    expect(subtotal).toHaveValue('13.70')
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))
    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice).toMatchObject({ subtotal: '13.70', vat: '.69', total: '14.39' })
  })

  it('offers the type the document shows and sends it (decision 48)', async () => {
    const order = detail({
      invoice: { ...detail().invoice!, document_type: 'NON_POSTABLE' },
      issues: [{ code: 'type_conflict', severity: 'ERROR', field: 'document_type',
        message: 'The model read it as a non-postable document, but it shows a payment.',
        suggestion: 'RECEIPT' }],
    })  // prettier-ignore
    const api = await open(backend(order))
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Use: Expense' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice.document_type).toBe('RECEIPT')
  })

  it('sends amounts exactly as typed and empty fields as null', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.clear(screen.getByLabelText('Total'))
    await user.type(screen.getByLabelText('Total'), '1,050.10')
    await user.clear(screen.getByLabelText('Customer'))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect(sent(api).invoice).toMatchObject({ total: '1050.10', recipient_name: null, due_date: null })
    expect((sent(api).invoice.lines as unknown[])[0]).toEqual({
      description: 'Milk', qty: '10', unit_price: '60.00', amount: '600.00',
      account_code: '5000', tax_type: 'STANDARD_5', item_code: null,
    })  // prettier-ignore
  })

  it('shows the barcode under a line and keeps it when saving (decision 82)', async () => {
    const lines = (detail().invoice?.lines ?? []).map((line, n) => (n === 0 ? { ...line, item_code: '6297000611013' } : line))
    const api = await open(backend(detail({ invoice: { ...detail().invoice!, lines } })))
    const user = userEvent.setup()

    expect(within(screen.getByRole('listitem', { name: 'Line 1' })).getByText('Barcode 6297000611013')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect((sent(api).invoice.lines as { item_code: string | null }[])[0]?.item_code).toBe('6297000611013')
  })

  it('checks the totals while typing', async () => {
    const user = userEvent.setup()
    await open()
    const totals = screen.getByRole('region', { name: 'Totals check' })
    expect(totals).toHaveTextContent('Lines add up to the subtotal1,000.00')

    const amount = within(screen.getByRole('listitem', { name: 'Line 2' })).getByLabelText('Amount')
    await user.clear(amount)
    await user.type(amount, '410')

    expect(totals).toHaveTextContent('1,010.00 vs 1,000.00, off by 10.00')
    expect(totals).not.toHaveTextContent('Subtotal + VAT')
  })

  it('adds and removes lines', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Remove line 1' }))
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    const added = within(screen.getByRole('listitem', { name: 'Line 2' }))
    await user.type(added.getByLabelText('Description'), 'Butter')
    await user.type(added.getByLabelText('Amount'), '25.5')
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    const lines = sent(api).invoice.lines as { description: string; amount: string }[]
    expect(lines.map((line) => [line.description, line.amount])).toEqual([
      ['Cheese', '400.00'], ['Butter', '25.5'],
    ])  // prettier-ignore
  })

  it('codes a line from the client accounts and says where a code came from', async () => {
    const api = await open()
    const user = userEvent.setup()
    expect(within(screen.getByRole('listitem', { name: 'Line 1' })).getByText('AI suggestion'))
      .toBeInTheDocument()

    await user.click(screen.getByRole('combobox', { name: 'Account for line 2' }))
    await user.click(await screen.findByRole('option', { name: '5010 Beverage Cost' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect((sent(api).invoice.lines as { account_code: string }[])[1]?.account_code).toBe('5010')
  })

  it('shows an account without a number by its name and keeps its reference (decision 74)', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: 'Account for line 2' }))
    await user.click(await screen.findByRole('option', { name: 'Office Supplies' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect((sent(api).invoice.lines as { account_code: string }[])[1]?.account_code)
      .toBe('1579923000000000400')
  })

  it('lists the accounts in the accounting system\'s groups, provisions included (decision 112)', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: 'Account for line 2' }))
    const list = await screen.findByRole('listbox')
    const text = list.textContent ?? ''
    const order = ['Cost Of Goods Sold', 'Expense', 'Other Current Liability'].map((heading) => text.indexOf(heading))
    expect(order.every((at) => at >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b)) // in the server's order
    await user.type(screen.getByRole('combobox', { name: 'Search accounts' }), 'grease{Enter}')

    expect(screen.getByRole('combobox', { name: 'Account for line 2' })).toHaveTextContent('Provision for Grease Trap')
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))
    await waitFor(() => expect(sent(api)).toBeDefined())
    expect((sent(api).invoice.lines as { account_code: string }[])[1]?.account_code).toBe('1579923000000000500')
  })

  it('finds an account by typing part of its name or code, and chooses it with the keyboard', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: 'Account for line 2' }))
    const search = await screen.findByRole('combobox', { name: 'Search accounts' })
    expect(search).toHaveFocus() // type straight away
    await user.type(search, 'bev')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['5010 Beverage Cost'])
    await user.clear(search)
    await user.type(search, 'xyz')
    expect(screen.getByText('No account matches.')).toBeInTheDocument()
    await user.clear(search)
    await user.type(search, '5000{Enter}') // by code

    expect(screen.getByRole('combobox', { name: 'Account for line 2' })).toHaveTextContent('5000 Food Cost')
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))
    await waitFor(() => expect(sent(api)).toBeDefined())
    expect((sent(api).invoice.lines as { account_code: string }[])[1]?.account_code).toBe('5000')
  })

  it('puts the account suggested for the line on top, and can take an account off a line', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: 'Account for line 1' }))
    const suggested = await screen.findByRole('group', { name: 'Suggested' })
    expect(within(suggested).getAllByRole('option').map((o) => o.textContent)).toEqual(['5000 Food Cost'])
    await user.click(screen.getByRole('option', { name: 'Choose an account' }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    expect((sent(api).invoice.lines as { account_code: string | null }[])[0]?.account_code).toBeNull()
  })

  it('sets one account and VAT on every line at once (decision 49)', async () => {
    const api = await open()
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: 'Account for all lines' }))
    await user.click(await screen.findByRole('option', { name: '5010 Beverage Cost' }))
    await user.click(screen.getByRole('combobox', { name: 'VAT for all lines' }))
    await user.click(await screen.findByRole('option', { name: /\(ZERO\)/ }))
    await user.click(screen.getByRole('button', { name: 'Save & re-check' }))

    await waitFor(() => expect(sent(api)).toBeDefined())
    const lines = sent(api).invoice.lines as { account_code: string, tax_type: string }[]
    expect(lines.map((l) => [l.account_code, l.tax_type])).toEqual([['5010', 'ZERO'], ['5010', 'ZERO']])
  })

  it('shows the original invoice field for credit notes only', async () => {
    const user = userEvent.setup()
    await open()
    expect(screen.queryByLabelText('Original invoice')).not.toBeInTheDocument()

    await user.click(screen.getByRole('combobox', { name: 'Document type' }))
    await user.click(await screen.findByRole('option', { name: 'Credit note' }))

    expect(screen.getByLabelText('Original invoice')).toBeInTheDocument()
  })

  it('asks for the document by hand when the extraction could not be read', async () => {
    await open(backend(detail({ invoice: null })))

    expect(screen.getByText(/Enter the document by hand/)).toBeInTheDocument()
    expect(screen.getByLabelText('Supplier')).toHaveValue('')
  })

  it('says when item codes were removed from descriptions', async () => {
    await open(backend(detail({ cleaned_descriptions: 2 })))

    expect(screen.getByText(/Item codes or quantity prefixes removed from 2 descriptions/)).toBeInTheDocument()
  })

  it('says when unit prices were worked out from line totals', async () => {
    await open(backend(detail({ repaired_unit_prices: 2 })))

    expect(screen.getByText(/Unit price worked out from the line total on 2 lines/)).toBeInTheDocument()
  })

  it('says why a bill came back from posting', async () => {
    const reason = "Not sent to Xero: line 1: account 5010 is not in Xero's chart of accounts: choose another"
    await open(backend(detail({ failure_reason: reason })))

    expect(screen.getByText('Sent back: not posted')).toBeInTheDocument()
    expect(screen.getByText(reason)).toBeInTheDocument()
  })

  it('shows a send that gave up, tries it again, and offers no send back once it may exist', async () => {
    const failed = detail({
      status: 'POSTING',
      sending: { state: 'failed', reason: 'unexpected error (RuntimeError)', next_try_at: null,
                 can_send_back: false, as_expense: false },
    })  // prettier-ignore
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}`]: failed,
      [`POST /documents/${ID}/send-again`]: detail({
        status: 'POSTING', sending: { state: 'waiting', reason: null, next_try_at: null, can_send_back: false, as_expense: false },
      }),
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    const box = screen.getByRole('alert', { name: 'Could not send' })
    expect(box).toHaveTextContent('unexpected error (RuntimeError)')
    expect(within(box).queryByRole('button', { name: 'Send back to review' })).not.toBeInTheDocument()
    expect(box).toHaveTextContent('It may already be in the accounting system')
    await user.click(within(box).getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(api.calls).toContain(`POST /documents/${ID}/send-again`))
    await waitFor(() => expect(screen.queryByRole('alert', { name: 'Could not send' })).not.toBeInTheDocument())
  })

  it('sends a failed document back to review while it cannot exist there yet', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}`]: detail({
        status: 'POSTING',
        sending: { state: 'failed', reason: 'made-up error', next_try_at: null, can_send_back: true, as_expense: false },
      }),
      [`POST /documents/${ID}/send-back`]: detail({
        failure_reason: 'Sent back after it could not be sent: made-up error',
      }),
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    await user.click(screen.getByRole('button', { name: 'Send back to review' }))

    await waitFor(() => expect(api.calls).toContain(`POST /documents/${ID}/send-back`))
    expect(await screen.findByText('Sent back after it could not be sent: made-up error')).toBeInTheDocument()
  })

  it('No VAT puts the 5% lines on No VAT and empties the VAT; back again restores them (decision 105)', async () => {
    const withNone: CodingOptions = { ...OPTIONS, tax_types: [...OPTIONS.tax_types, { tax_type: 'NONE', code: 'NO_VAT' }] }
    const doc = detail({ invoice: { ...detail().invoice!, lines: [
      { description: 'Milk', qty: '10', unit_price: '60.00', amount: '600.00', account_code: '5000', tax_type: 'STANDARD_5' },
      { description: 'Bread', qty: null, unit_price: null, amount: '400.00', account_code: '5000', tax_type: 'ZERO' },
    ] } })  // prettier-ignore
    const api = mockApi({
      '/health/ready': READY, '/clients/cafe/coding-options': withNone,
      [`/documents/${ID}`]: doc, [`PATCH /documents/${ID}`]: doc,
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    await user.click(screen.getByRole('combobox', { name: 'Amounts are' }))
    await user.click(await screen.findByRole('option', { name: 'No VAT' }))

    expect(screen.getByRole('combobox', { name: 'VAT for line 1' })).toHaveTextContent('No VAT')
    expect(screen.getByRole('combobox', { name: 'VAT for line 2' })).toHaveTextContent('Zero rated')  // its own meaning
    expect(screen.getByLabelText('VAT')).toHaveValue('')
    expect(screen.getByLabelText('Subtotal')).toHaveValue('1050.00')  // = the total, unchanged
    // Decision 106: the printed VAT goes into the line that left 5%, and the click saves.
    expect(within(screen.getByRole('listitem', { name: 'Line 1' })).getByLabelText('Amount')).toHaveValue('650.00')
    expect(within(screen.getByRole('listitem', { name: 'Line 1' })).getByLabelText('Unit price')).toHaveValue('65.00')
    await waitFor(() => expect(sent(api).invoice).toMatchObject({ amount_type: 'NO_TAX', vat: null, total: '1050.00' }))
    const lines = sent(api).invoice.lines as { tax_type: string; amount: string }[]
    expect(lines.map((l) => [l.tax_type, l.amount])).toEqual([['NONE', '650.00'], ['ZERO', '400.00']])

    await user.click(screen.getByRole('combobox', { name: 'Amounts are' }))
    await user.click(await screen.findByRole('option', { name: 'VAT added on top' }))

    expect(screen.getByRole('combobox', { name: 'VAT for line 1' })).toHaveTextContent('Standard 5%')
    expect(screen.getByRole('combobox', { name: 'VAT for line 2' })).toHaveTextContent('Zero rated')
    expect(screen.getByLabelText('VAT')).toHaveValue('50.00')  // back, without typing
    expect(within(screen.getByRole('listitem', { name: 'Line 1' })).getByLabelText('Amount')).toHaveValue('600.00')
    await waitFor(() => expect(sent(api).invoice).toMatchObject({ amount_type: 'EXCLUSIVE', vat: '50.00' }))
  })

  it('back from No VAT puts the VAT the AI read in the empty VAT box (decision 106)', async () => {
    const withNone: CodingOptions = { ...OPTIONS, tax_types: [...OPTIONS.tax_types, { tax_type: 'NONE', code: 'NO_VAT' }] }
    const doc = detail({
      invoice: { ...detail().invoice!, amount_type: 'NO_TAX', vat: null, lines: [
        { description: 'Milk', qty: '10', unit_price: '60.00', amount: '600.00', account_code: '5000', tax_type: 'NONE' },
        { description: 'Cheese', qty: null, unit_price: null, amount: '400.00', account_code: '5000', tax_type: 'NONE' },
      ] },
      corrections: [{ field: 'vat', model_value: '50.00', final_value: null }],
    })  // prettier-ignore
    const api = mockApi({
      '/health/ready': READY, '/clients/cafe/coding-options': withNone,
      [`/documents/${ID}`]: doc, [`PATCH /documents/${ID}`]: doc,
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    await user.click(screen.getByRole('combobox', { name: 'Amounts are' }))
    await user.click(await screen.findByRole('option', { name: 'VAT added on top' }))

    expect(screen.getByLabelText('VAT')).toHaveValue('50.00')
    expect(within(screen.getByRole('listitem', { name: 'Line 1' })).getByLabelText('Amount')).toHaveValue('600.00')  // lines 1000 + 50 = 1050: no change
    await waitFor(() => expect(sent(api).invoice).toMatchObject({ amount_type: 'EXCLUSIVE', vat: '50.00' }))
  })

  it('leaves the lines alone when the company has no No VAT code', async () => {
    const user = userEvent.setup()
    await open(mockApi({ '/health/ready': READY, '/clients/cafe/coding-options': OPTIONS, [`/documents/${ID}`]: detail() }))

    await user.click(screen.getByRole('combobox', { name: 'Amounts are' }))
    await user.click(await screen.findByRole('option', { name: 'No VAT' }))

    expect(screen.getByRole('combobox', { name: 'VAT for line 1' })).toHaveTextContent('Standard 5%')
  })

  it('says how the lines will be sent to the connected accounting system', async () => {
    await open(mockApi({
      '/health/ready': READY, '/clients/cafe/coding-options': OPTIONS, [`/documents/${ID}`]: detail(),
      '/clients': [{ client_id: 'cafe', name: 'Cafe', line_grouping: 'BY_ITEM', expenses_sent_as: 'BILL', paid_through: null, own_trns: [] }],
      '/clients/cafe/accounting': { connected: true, provider_name: 'Xero' },
    }))  // prettier-ignore

    const lines = screen.getByRole('region', { name: 'Lines' })
    expect(await within(lines).findByText(
      'Sent to Xero item by item: identical items as one line, their quantity added.',
    )).toBeInTheDocument()  // prettier-ignore
  })

  it('chooses the account an expense was paid through, and says Approve makes it final (decision 89)', async () => {
    const expense = detail({
      document_type: 'RECEIPT', errors: 0, warnings: 0, issues: [],
      invoice: { ...detail().invoice!, document_type: 'RECEIPT', paid_through: '4600361' },
    })  // prettier-ignore
    const api = mockApi({
      '/health/ready': READY, [`/documents/${ID}`]: expense, [`PATCH /documents/${ID}`]: expense,
      '/clients': [{ client_id: 'cafe', name: 'Cafe', line_grouping: 'BY_ITEM', expenses_sent_as: 'EXPENSE', paid_through: '4600361', own_trns: [] }],
      '/clients/cafe/accounting': { connected: true, provider_name: 'Zoho Books', expenses_blocked: null },
      '/clients/cafe/coding-options': { ...OPTIONS, paid_through: [
        { code: '4600361', label: 'Petty Cash', group: 'Cash' },
        { code: '4600370', label: 'Employee Reimbursements', group: 'Other Current Liability' },
      ] },
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    const paid = await screen.findByRole('combobox', { name: 'Paid through' })
    expect(paid).toHaveTextContent('Petty Cash')
    expect(await screen.findByText('Final in Zoho Books once approved: paid through Petty Cash.')).toBeInTheDocument()
    await user.click(paid)
    await user.click(await screen.findByRole('option', { name: 'Employee Reimbursements' }))
    await user.click(screen.getByRole('button', { name: /Save/ }))

    await waitFor(() => expect(sent(api).invoice.paid_through).toBe('4600370'))
  })

  it('asks for no paid-through account on a bill, or while expenses go as bills', async () => {
    const api = mockApi({
      '/health/ready': READY, [`/documents/${ID}`]: detail(), [`PATCH /documents/${ID}`]: detail(),
      '/clients': [{ client_id: 'cafe', name: 'Cafe', line_grouping: 'BY_ITEM', expenses_sent_as: 'EXPENSE', paid_through: null, own_trns: [] }],
      '/clients/cafe/accounting': { connected: true, provider_name: 'Zoho Books', expenses_blocked: null },
      '/clients/cafe/coding-options': OPTIONS,
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    expect(screen.queryByRole('combobox', { name: 'Paid through' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('combobox', { name: 'Document type' }))
    await user.click(await screen.findByRole('option', { name: 'Expense' }))
    expect(await screen.findByRole('combobox', { name: 'Paid through' })).toHaveTextContent('Not chosen')
  })

  it('shows the outlet set from the run, says when one is missing, and saves the one chosen (decision 108)', async () => {
    const missing = detail({
      errors: 0, warnings: 0, choices: 1, queue: 'READY',
      issues: [{ code: 'outlet_missing', severity: 'CHOICE', field: 'outlet',
                 message: 'Outlet: choose the branch this document belongs to.' }],
      invoice: { ...detail().invoice!, outlet: null },
    })  // prettier-ignore
    const api = mockApi({
      '/health/ready': READY, [`/documents/${ID}`]: missing, [`PATCH /documents/${ID}`]: missing,
      '/clients': [], '/clients/cafe/accounting': { connected: true, provider_name: 'Zoho Books' },
      '/clients/cafe/coding-options': { ...OPTIONS, outlets: [
        { code: 'o-head', label: 'Head Office' }, { code: 'o-catraz', label: 'Al Catraz' },
        { code: 'o-marina', label: 'Marina' },
      ] },
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    const outlet = await screen.findByRole('combobox', { name: 'Outlet' })
    expect(outlet).toHaveTextContent('Not chosen')
    expect(screen.getAllByText('Outlet: choose the branch this document belongs to.').length).toBeGreaterThan(0)
    await user.click(outlet)
    await user.click(await screen.findByRole('option', { name: 'Marina' }))
    await user.click(screen.getByRole('button', { name: /Save/ }))

    await waitFor(() => expect(sent(api).invoice.outlet).toBe('o-marina'))
  })

  it('asks for no outlet when the company has none or one', async () => {
    const api = mockApi({
      '/health/ready': READY, [`/documents/${ID}`]: detail(), [`PATCH /documents/${ID}`]: detail(),
      '/clients': [], '/clients/cafe/accounting': { connected: true, provider_name: 'Zoho Books' },
      '/clients/cafe/coding-options': OPTIONS,
    })  // prettier-ignore
    await open(api)

    await screen.findByRole('combobox', { name: 'Amounts are' })
    expect(screen.queryByRole('combobox', { name: 'Outlet' })).not.toBeInTheDocument()
  })

  it('links a posted document to the bill in the accounting system', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      '/clients/cafe/accounting': { provider_name: 'Xero' },
      [`/documents/${ID}`]: detail({
        status: 'POSTED',
        sending: { state: 'posted', reason: null, next_try_at: null, can_send_back: false, as_expense: false,
                   arrived_as: 'awaiting_approval' },
        external_url: 'https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=bill-1',
      }),
    })  // prettier-ignore
    await open(api)

    const status = screen.getByRole('status', { name: 'Sending' })
    await waitFor(() => expect(status).toHaveTextContent('Posted to Xero, waiting for approval there.'))
    expect(within(status).getByRole('link', { name: 'Open in Xero' })).toHaveAttribute(
      'href', 'https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=bill-1',
    )  // prettier-ignore
  })

  it.each([
    ['draft', 'Posted to Zoho Books as a draft: check it there, then Mark as Open.', 'text-success'],
    ['final', 'Posted to Zoho Books as final, not as a draft: it is already in the books there. Check it in Zoho Books now.', 'text-warning'],
    [null, 'Posted to Zoho Books.', 'text-success'],
  ] as const)('says how a posted bill arrived there: %s (decision 114)', async (arrived, text, tone) => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      '/clients/cafe/accounting': { provider_name: 'Zoho Books' },
      [`/documents/${ID}`]: detail({
        status: 'POSTED',
        sending: { state: 'posted', reason: null, next_try_at: null, can_send_back: false, as_expense: false,
                   arrived_as: arrived },
        external_url: 'https://books.zoho.ae/app/905001#/bills/4700',
      }),
    })  // prettier-ignore
    await open(api)

    const status = screen.getByRole('status', { name: 'Sending' })
    await waitFor(() => expect(status).toHaveTextContent(text))
    expect(status.outerHTML).toContain(tone)  // amber when it is already final there
    if (tone === 'text-success') expect(status.outerHTML).not.toContain('text-warning')
  })

  it('shows who did what, oldest first, closed with who approved and sent it (decision 115)', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      '/clients/cafe/accounting': { provider_name: 'Zoho Books' },
      [`/documents/${ID}`]: detail({
        status: 'POSTED',
        sending: { state: 'posted', reason: null, next_try_at: null, can_send_back: false, as_expense: false,
                   arrived_as: 'draft' },
        approved_by: 'Ira', sent_by: 'Eva',
        history: [
          { at: '2026-12-02T12:45:00', event: 'run_started', by: 'Eva', reason: null, arrived_as: null },
          { at: '2026-12-02T12:47:00', event: 'read', by: null, reason: null, arrived_as: null },
          { at: '2026-12-03T15:38:00', event: 'rejected', by: 'Ira', reason: 'DUPLICATE', arrived_as: null },
          { at: '2026-12-03T15:40:00', event: 'brought_back', by: 'Ira', reason: 'brought back', arrived_as: null },
          { at: '2026-12-03T15:43:00', event: 'approved', by: 'Ira', reason: null, arrived_as: null },
          { at: '2026-12-03T15:44:00', event: 'sent', by: 'Eva', reason: null, arrived_as: null },
          { at: '2026-12-03T15:44:30', event: 'posted', by: null, reason: null, arrived_as: 'draft' },
        ],
      }),
    })  // prettier-ignore
    const user = userEvent.setup()
    await open(api)

    const summary = await screen.findByText('History')
    expect(summary.closest('summary')).toHaveTextContent('History: approved by Ira, sent by Eva')
    await user.click(summary)
    const steps = within(screen.getByRole('list', { name: 'History' })).getAllByRole('listitem')
    expect(steps.map((s) => s.textContent)).toEqual([
      '2 Dec 2026 12:45Run started by Eva',
      '2 Dec 2026 12:47Read and checked by Clearbook',
      '3 Dec 2026 15:38Rejected by Ira: a duplicate',
      '3 Dec 2026 15:40Brought back from Rejected by Ira',
      '3 Dec 2026 15:43Approved by Ira',
      '3 Dec 2026 15:44Sent to Zoho Books by Eva',
      '3 Dec 2026 15:44Posted to Zoho Books by Clearbook, as a draft',
    ])
  })

  it('shows no history box when there is no history', async () => {
    await open(backend(detail()))
    await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByText('History')).not.toBeInTheDocument()
  })

  it('says a posted expense went as an expense, and links to it there (decision 89)', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      '/clients/cafe/accounting': { provider_name: 'Zoho Books' },
      [`/documents/${ID}`]: detail({
        status: 'POSTED',
        sending: { state: 'posted', reason: null, next_try_at: null, can_send_back: false, as_expense: true },
        external_url: 'https://books.zoho.ae/app/905001#/expenses/4800',
      }),
    })  // prettier-ignore
    await open(api)

    const status = screen.getByRole('status', { name: 'Sending' })
    await waitFor(() => expect(status).toHaveTextContent('Posted to Zoho Books as an expense.'))
    expect(within(status).getByRole('link', { name: 'Open in Zoho Books' })).toHaveAttribute(
      'href', 'https://books.zoho.ae/app/905001#/expenses/4800',
    )  // prettier-ignore
  })

  it('says an approval waits for Send, and takes it back with Undo (decision 98)', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      '/clients/cafe/accounting': { provider_name: 'Xero' },
      [`/documents/${ID}`]: detail({
        status: 'APPROVED',
        sending: { state: 'held', reason: null, next_try_at: null, can_send_back: false, as_expense: false },
      }),
      [`POST /documents/${ID}/undo-approval`]: detail({ status: 'IN_REVIEW', sending: null }),
    })  // prettier-ignore
    await open(api)
    const user = userEvent.setup()

    const status = screen.getByRole('status', { name: 'Sending' })
    await waitFor(() => expect(status).toHaveTextContent('Approved, waiting for Send: it goes to Xero when someone sends it'))
    await user.click(within(status).getByRole('button', { name: 'Undo approval' }))

    await waitFor(() => expect(api.bodies[`POST /documents/${ID}/undo-approval`]).toEqual({}))
  })

  it('sends a posted bill again once the accounting system says it was deleted (decision 76)', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      '/clients/cafe/accounting': { provider_name: 'Zoho Books' },
      [`/documents/${ID}`]: detail({
        status: 'POSTED',
        sending: { state: 'posted', reason: null, next_try_at: null, can_send_back: false, as_expense: false },
      }),
      [`POST /documents/${ID}/reopen-deleted`]: detail({ status: 'IN_REVIEW', sending: null }),
    })  // prettier-ignore
    await open(api)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Deleted in Zoho Books? Send again' }))

    await waitFor(() => expect(api.bodies[`POST /documents/${ID}/reopen-deleted`]).toEqual({}))
  })

  it('says a paused document waits for a new sign-in, and where to give it', async () => {
    await open(backend(detail({
      status: 'POSTING',
      sending: { state: 'paused', reason: 'Xero access was withdrawn (invalid_grant)', next_try_at: null,
                 can_send_back: false, as_expense: false },
    })))  // prettier-ignore

    const status = screen.getByRole('status', { name: 'Sending' })
    expect(status).toHaveTextContent('Paused: Xero access was withdrawn (invalid_grant).')
    expect(within(status).getByRole('link', { name: 'Connect again on the Organization or Business page' })).toHaveAttribute(
      'href', '/clients',
    )  // prettier-ignore
  })

  it('cannot change a document that is no longer in review', async () => {
    await open(backend(detail({ status: 'POSTED' })))

    expect(screen.getByText(/it can no longer be changed/)).toBeInTheDocument()
    expect(screen.getByLabelText('Supplier')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save & re-check' })).not.toBeInTheDocument()
  })

  it('says why a save failed', async () => {
    mockApi({
      '/health/ready': READY,
      '/clients': [],
      [`/documents/${ID}`]: detail(),
      [`PATCH /documents/${ID}`]: reply(409, { detail: 'status is no longer IN_REVIEW' }),
      '/clients/cafe/coding-options': OPTIONS,
    })
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    await user.click(await screen.findByRole('button', { name: 'Save & re-check' }))

    expect(await screen.findByText('Not saved')).toBeInTheDocument()
    expect(screen.getByText('status is no longer IN_REVIEW')).toBeInTheDocument()
  })
})

describe('reject', () => {
  function rejectBackend() {
    return mockApi({
      '/health/ready': READY,
      '/clients': [],
      [`/documents/${ID}`]: detail(),
      [`POST /documents/${ID}/reject`]: detail({ status: 'REJECTED', updated_at: '2026-10-21T08:03:00Z' }),
      '/clients/cafe/coding-options': OPTIONS,
    })
  }

  it('brings a rejected document back to review', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}`]: detail({ status: 'REJECTED' }),
      [`POST /documents/${ID}/restore`]: detail(),
    })  // prettier-ignore
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    const panel = await screen.findByRole('region', { name: 'Rejected document' })
    await user.click(within(panel).getByRole('button', { name: 'Bring back to review' }))

    await waitFor(() => expect(api.calls).toContain(`POST /documents/${ID}/restore`))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Rejected document' })).not.toBeInTheDocument())
  })

  it('deletes a rejected document permanently only after asking', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}`]: detail({ status: 'REJECTED' }),
      [`DELETE /documents/${ID}`]: {},
      '/documents': { documents: [], total: 0, counts: { EXCEPTION: 0, CHECK: 0, READY: 0 } },
    })  // prettier-ignore
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    const panel = await screen.findByRole('region', { name: 'Rejected document' })
    await user.click(within(panel).getByRole('button', { name: 'Delete permanently' }))
    expect(api.calls).not.toContain(`DELETE /documents/${ID}`)  // said no
    await user.click(within(panel).getByRole('button', { name: 'Delete permanently' }))

    await waitFor(() => expect(api.calls).toContain(`DELETE /documents/${ID}`))
    expect(confirm.mock.calls[0]?.[0]).toMatch(/cannot be undone/)
  })

  it('rejects with a reason from the list', async () => {
    const api = rejectBackend()
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    await user.click(await screen.findByRole('button', { name: 'Reject…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Reject this document' })
    expect(within(dialog).getByRole('button', { name: 'Reject document' })).toBeDisabled()
    await user.click(within(dialog).getByRole('radio', { name: /Duplicate/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Reject document' }))

    await waitFor(() =>
      expect(api.bodies[`POST /documents/${ID}/reject`]).toEqual({ reason: 'DUPLICATE', note: null }),
    )
    expect(await screen.findByRole('region', { name: 'Rejected document' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('needs a note for the reason Other', async () => {
    const api = rejectBackend()
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    await user.click(await screen.findByRole('button', { name: 'Reject…' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('radio', { name: /Other/ }))
    const confirm = within(dialog).getByRole('button', { name: 'Reject document' })
    expect(confirm).toBeDisabled()
    await user.type(within(dialog).getByLabelText('Note'), '  Personal purchase  ')
    await user.click(confirm)

    await waitFor(() =>
      expect(api.bodies[`POST /documents/${ID}/reject`]).toEqual({
        reason: 'OTHER', note: 'Personal purchase',
      }),
    )  // prettier-ignore
  })

  it('is not offered for a parked document', async () => {
    await open(backend(detail({ status: 'NON_POSTABLE', document_type: 'NON_POSTABLE' })))

    expect(screen.getByRole('button', { name: 'Save & re-check' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject…' })).not.toBeInTheDocument()
  })
})

describe('read again with AI (decision 55)', () => {
  it('reads the document again only after asking, then shows it is being read', async () => {
    const api = mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}`]: detail(),
      [`POST /documents/${ID}/reextract`]: detail({ status: 'READ', queue: null,
        updated_at: '2026-10-21T08:04:00Z' }),
    })  // prettier-ignore
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    await user.click(await screen.findByRole('button', { name: 'Read again with AI' }))
    expect(api.calls).not.toContain(`POST /documents/${ID}/reextract`)  // said no
    await user.click(screen.getByRole('button', { name: 'Read again with AI' }))

    await waitFor(() => expect(api.calls).toContain(`POST /documents/${ID}/reextract`))
    expect(confirm.mock.calls[0]?.[0]).toMatch(/Your changes on this document will be replaced/)
    expect(await screen.findByRole('status', { name: 'Reading again' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save & re-check' })).not.toBeInTheDocument()
  })

  it('is offered for a parked document', async () => {
    await open(backend(detail({ status: 'NON_POSTABLE', document_type: 'NON_POSTABLE' })))
    expect(screen.getByRole('button', { name: 'Read again with AI' })).toBeInTheDocument()
  })

  it('is not offered once approved', async () => {
    await open(backend(detail({ status: 'APPROVED' })))
    expect(screen.queryByRole('button', { name: 'Read again with AI' })).not.toBeInTheDocument()
  })
})

describe('answer key (decision 63)', () => {
  function withAnswerKey(savedAt: string | null): FakeApi {
    return mockApi({
      '/health/ready': READY, '/clients': [], '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}`]: detail(),
      [`/documents/${ID}/answer-key`]: { saved_at: savedAt },
      [`POST /documents/${ID}/answer-key`]: { saved_at: '2026-10-21T08:05:00Z' },
      [`DELETE /documents/${ID}/answer-key`]: { saved_at: null },
    })  // prettier-ignore
  }

  it('keeps the document as saved as a correct answer, approving nothing', async () => {
    const api = await open(withAnswerKey(null))
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Correct: add to answer key' }))

    expect(await screen.findByText('In answer key')).toBeInTheDocument()
    expect(api.calls).toContain(`POST /documents/${ID}/answer-key`)
    expect(api.calls.some((call) => call.includes('/approve'))).toBe(false)
  })

  it('asks to save first while there are unsaved changes', async () => {
    await open(withAnswerKey(null))
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: 'Correct: add to answer key' })

    await user.type(screen.getByRole('textbox', { name: 'Number' }), '9')

    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', 'Save your changes first')
  })

  it('offers to update an answer kept before the document was saved again', async () => {
    await open(withAnswerKey('2026-10-21T08:00:30Z'))  // the document was saved at 08:01

    expect(await screen.findByRole('button', { name: 'Update answer key' })).toBeInTheDocument()
  })

  it('takes a document out of the answer key', async () => {
    const api = await open(withAnswerKey('2026-10-21T08:05:00Z'))
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Remove' }))

    expect(await screen.findByRole('button', { name: 'Correct: add to answer key' })).toBeInTheDocument()
    expect(api.calls).toContain(`DELETE /documents/${ID}/answer-key`)
  })
})

describe('unsaved changes', () => {
  it('asks before leaving with unsaved edits, and stays when told to', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const user = userEvent.setup()
    backend()
    const router = renderApp(`/documents/${ID}`)
    await screen.findByRole('form', { name: 'Review' })

    await user.type(screen.getByLabelText('Supplier'), ' X')
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    void router.navigate('/queue')

    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith('You have unsaved changes. Leave without saving?'),
    )
    expect(router.state.location.pathname).toBe(`/documents/${ID}`)
    expect(screen.getByLabelText('Supplier')).toHaveValue('Fresh Farms Trading LLC X')
  })

  it('leaves freely when nothing was changed', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    backend()
    const router = renderApp(`/documents/${ID}`)
    await screen.findByRole('form', { name: 'Review' })

    await router.navigate('/queue')

    expect(confirm).not.toHaveBeenCalled()
    expect(router.state.location.pathname).toBe('/queue')
  })
})

describe('field highlight', () => {
  const PLACES: Record<string, unknown> = {
    'amount:1050.00': [{ page: 1, box: [0.6, 0.8, 0.7, 0.82], exact: true }],
    'amount:1060.00': [],
    'trn:100444555666003': [{ page: 2, box: [0.1, 0.2, 0.4, 0.22], exact: true }],
    'text:Fresh Farms Trading LLC': [{ page: 1, box: [0.1, 0.05, 0.5, 0.08], exact: false }],
    'amount:400.00': [
      { page: 1, box: [0.6, 0.5, 0.7, 0.52], exact: true },
      { page: 2, box: [0.6, 0.1, 0.7, 0.12], exact: true },
    ],
  }

  function locatingBackend() {
    return mockApi({
      '/health/ready': READY,
      '/clients': [],
      [`/documents/${ID}`]: detail(),
      '/clients/cafe/coding-options': OPTIONS,
      [`/documents/${ID}/locate`]: (request: Request) => {
        const params = new URL(request.url).searchParams
        return { places: PLACES[`${params.get('kind')}:${params.get('value')}`] ?? [] }
      },
    })
  }

  async function openLocating() {
    const api = locatingBackend()
    renderApp(`/documents/${ID}`)
    await screen.findByRole('form', { name: 'Review' })
    return api
  }

  it('highlights where the focused field is printed', async () => {
    await openLocating()
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('Total'))

    const [box] = await screen.findAllByTestId('highlight')
    expect(box).toHaveStyle({ left: '59.6%', top: '79.6%' })
    expect(box).toHaveAttribute('data-exact', 'true')
    expect(screen.getByText('Total:').parentElement).toHaveTextContent('Total: 1 place')
  })

  it('turns to the page where the value is printed', async () => {
    await openLocating()
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('Supplier VAT registration no'))

    await screen.findByTestId('highlight')
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Page 2 of the document' })).toBeInTheDocument()
  })

  it('says when a value is not printed, and follows what is typed', async () => {
    const api = await openLocating()
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('Total'))
    await screen.findByTestId('highlight')
    await user.clear(screen.getByLabelText('Total'))
    await user.type(screen.getByLabelText('Total'), '1060.00')

    expect(await screen.findByText(/not found in the page text/)).toBeInTheDocument()
    expect(screen.queryByTestId('highlight')).not.toBeInTheDocument()
    const lookups = api.calls.filter((call) => call.includes('/locate?'))
    expect(lookups.some((call) => call.includes('value=1060.00'))).toBe(true)
    expect(lookups.some((call) => call.includes('value=106&'))).toBe(false) // waits for a pause
  })

  it('marks names found only approximately', async () => {
    await openLocating()
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('Supplier'))

    expect(await screen.findByTestId('highlight')).toHaveAttribute('data-exact', 'false')
    expect(screen.getByText(/dashed: most of the words/)).toBeInTheDocument()
  })

  it('highlights line values and offers the other pages they are on', async () => {
    await openLocating()
    const user = userEvent.setup()
    const line = within(screen.getByRole('listitem', { name: 'Line 2' }))

    await user.click(line.getByLabelText('Amount'))

    expect(await screen.findByText('Line 2 amount:')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'also on page 2' }))
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument()
    expect(screen.getAllByTestId('highlight')).toHaveLength(1)
  })
})

describe('corrections', () => {
  it('shows what the AI read under the fields that were changed', async () => {
    await open(backend(detail({
      corrections: [
        { field: 'total', model_value: '1060.00', final_value: '1050.00' },
        { field: 'invoice_date', model_value: '4520-05-04', final_value: '2026-05-04' },
        { field: 'vendor_name', model_value: null, final_value: 'Fresh Farms Trading LLC' },
        { field: 'lines[1].amount', model_value: '410.00', final_value: '400.00' },
        { field: 'lines[1].account_code', model_value: '5000', final_value: '5010' },
      ],
    })))  // prettier-ignore

    expect(screen.getByText('AI read: 1,060.00')).toBeInTheDocument()
    expect(screen.getByText('AI read: 4 May 4520')).toBeInTheDocument()
    expect(screen.getByText('AI read: nothing')).toBeInTheDocument()
    const line = within(screen.getByRole('listitem', { name: 'Line 2' }))
    expect(line.getByText('Amount: AI read: 410.00')).toBeInTheDocument()
    expect(line.getByText('Account: suggested: 5000')).toBeInTheDocument()
  })
})

describe('approve', () => {
  const CLEAN = detail({ queue: 'CHECK', errors: 0, warnings: 1,
    issues: [{ code: 'vendor_new', severity: 'WARNING', field: 'vendor_name',
      message: 'New supplier.', suggestion: null }] })  // prettier-ignore

  function approveBackend(answer: unknown) {
    return mockApi({
      '/health/ready': READY,
      '/clients': [],
      [`/documents/${ID}`]: CLEAN,
      [`POST /documents/${ID}/approve`]: answer,
      '/clients/cafe/coding-options': OPTIONS,
    })
  }

  it('approves a document opened directly, then goes to its client\'s queue', async () => {
    const api = approveBackend(detail({ status: 'APPROVED', updated_at: '2026-10-21T09:00:00Z' }))
    const user = userEvent.setup()
    const router = renderApp(`/documents/${ID}`)

    await user.click(await screen.findByRole('button', { name: 'Approve' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/queue'))
    expect(router.state.location.search).toBe('?client=cafe')
    expect(api.calls).toContain(`POST /documents/${ID}/approve`)
    expect(await screen.findByRole('status', { name: 'Done' })).toHaveTextContent(/^Approved: /)
  })

  it('approves and opens the next document of the list it came from', async () => {
    const api = approveBackend(detail({ status: 'APPROVED', updated_at: '2026-10-21T09:00:00Z' }))
    const user = userEvent.setup()
    const router = renderApp(`/documents/${ID}`, { from: '/queue?client=cafe&queue=CHECK', ids: [ID, 'next-doc'] })

    expect(await screen.findByRole('navigation', { name: 'Documents in this list' })).toHaveTextContent('1 of 2')
    await user.click(screen.getByRole('button', { name: 'Approve & next' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/documents/next-doc'))
    expect(router.state.location.state).toMatchObject({ from: '/queue?client=cafe&queue=CHECK', flash: expect.stringMatching(/^Approved: /) })
    expect(api.calls).toContain(`POST /documents/${ID}/approve`)
  })

  it('says the approved document waits for Send when the company holds them (decision 98)', async () => {
    const held = { state: 'held' as const, reason: null, next_try_at: null, can_send_back: false, as_expense: false }
    approveBackend(detail({ status: 'APPROVED', sending: held }))
    const user = userEvent.setup()
    const router = renderApp(`/documents/${ID}`, { from: '/queue?client=cafe&queue=CHECK', ids: [ID, 'next-doc'] })

    await user.click(await screen.findByRole('button', { name: 'Approve & next' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/documents/next-doc'))
    expect(router.state.location.state).toMatchObject({ flash: expect.stringMatching(/^Approved, waiting for Send: /) })
  })

  it('cannot approve while errors remain', async () => {
    await open() // the default document has errors

    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByText('Fix the errors first')).toBeInTheDocument()
  })

  it('shows a choice still to make in blue, not as an error, and names it on Approve (decision 111)', async () => {
    const choosing = detail({
      errors: 0, warnings: 0, choices: 1, queue: 'READY', document_type: 'RECEIPT',
      invoice: { ...detail().invoice!, document_type: 'RECEIPT', paid_through: null },
      issues: [{ code: 'paid_through_missing', severity: 'CHOICE', field: 'paid_through',
                 message: 'Paid through: choose the account this expense was paid from (petty cash, a card, an employee ...).' }],
    })  // prettier-ignore
    mockApi({ '/health/ready': READY, '/clients': [], [`/documents/${ID}`]: choosing,
              '/clients/cafe/coding-options': OPTIONS })  // prettier-ignore
    renderApp(`/documents/${ID}`)

    const summary = await screen.findByRole('region', { name: 'Document issues' })
    expect(summary).toHaveTextContent('1 to choose · choose before approving')
    expect(summary).not.toHaveTextContent('error')
    expect(within(summary).getByLabelText('To choose')).toHaveClass('size-3.5')
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByText('Choose Paid through first')).toBeInTheDocument()
  })

  it('asks to save changes before approving', async () => {
    approveBackend(CLEAN)
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    await user.type(await screen.findByLabelText('Supplier'), ' X')

    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByText('Save your changes first')).toBeInTheDocument()
  })

  it('says why the server refused', async () => {
    approveBackend(reply(422, { detail: '1 error must be fixed before approval' }))
    const user = userEvent.setup()
    renderApp(`/documents/${ID}`)

    await user.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText('Not approved')).toBeInTheDocument()
    expect(screen.getByText('1 error must be fixed before approval')).toBeInTheDocument()
  })
})
