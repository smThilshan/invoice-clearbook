import { Check, CircleAlert, CircleDot, Plus, Save, Trash2, TriangleAlert } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import {
  Controller,
  type Control,
  type Path,
  type UseFormRegister,
  type UseFormSetValue,
  useFieldArray,
  useForm,
  useWatch,
} from 'react-hook-form'

import type {
  AmountType,
  Charge,
  CodingOptions,
  Correction,
  DocumentDetail,
  DocumentType,
  Issue,
  ValueKind,
} from '@/api/client'
import { AccountPicker } from '@/components/AccountPicker'
import { DateInput } from '@/components/DateInput'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { isIsoDate } from '@/lib/dates'
import { formatAmount, formatDate, TYPE_LABELS } from '@/lib/labels'
import { formatScaled, parseAmount, sumAmounts, withinTolerance } from '@/lib/money'
import { useDebounced } from '@/lib/useDebounced'
import { cn } from '@/lib/utils'

import {
  AMOUNT_TYPE_LABELS,
  emptyLine,
  FIELD_LABELS,
  type FormValues,
  type HeaderField,
  type IssueMap,
  followVatType,
  mapIssues,
  TAX_TYPE_LABELS,
  toFormValues,
  worst,
} from './formModel'

const NONE = '__none' // Radix Select items cannot have '' as their value
const LOCATE_DELAY_MS = 300 // wait for a pause in typing before looking the value up

/** The field being looked at, for the page viewer to highlight (task 4.6). */
export interface FieldTarget {
  label: string
  kind: ValueKind
  value: string
}

interface ActiveField {
  name: Path<FormValues>
  label: string
  kind: ValueKind
}

function locateKind(spec: FieldSpec): ValueKind {
  if (spec.name.endsWith('_trn')) return 'trn'
  if (spec.kind === 'date') return 'date'
  if (spec.kind === 'amount') return 'amount'
  return 'text'
}

interface FieldSpec {
  name: HeaderField
  kind?: 'text' | 'date' | 'amount' | 'code'
  workedOut?: boolean  // shown, never typed: worked out from other fields (decision 81)
}

interface Section {
  title: string
  fields: FieldSpec[]
  checksOnly?: boolean
}

const DOCUMENT: Section = {
  title: 'Supplier and document',
  fields: [
    { name: 'vendor_name' },
    { name: 'vendor_trn', kind: 'code' },
    { name: 'invoice_number', kind: 'code' },
    { name: 'invoice_date', kind: 'date' },
    { name: 'due_date', kind: 'date' },
  ],
}

const AMOUNTS: Section = {
  title: 'Amounts',
  fields: [
    { name: 'currency', kind: 'code' },
    { name: 'subtotal', kind: 'amount', workedOut: true },
    { name: 'vat', kind: 'amount' },
    { name: 'total', kind: 'amount' },
  ],
}

const CHECKS_ONLY: Section = {
  // Never posted (the client is the books' owner): used by the checks only, so folded away
  // unless one of them is flagged (task 4.15).
  title: 'Customer and PO number (checks only, not posted)',
  fields: [{ name: 'recipient_name' }, { name: 'recipient_trn', kind: 'code' }, { name: 'po_number', kind: 'code' }],
  checksOnly: true,
}

export interface ReviewSubmit {
  values: FormValues
  confirmed: string[]
}

/**
 * The invoice as the model read it, with every check's findings next to the field concerned
 * (task 4.5). Nothing is fixed silently (rule 8): printed values the checks read themselves
 * are offered as suggestions; the accountant decides.
 */
export function ReviewForm({
  document,
  options,
  editable,
  saving,
  onSave,
  onDirtyChange,
  onTarget,
  linesNote,
  expensesTo,
  actions,
}: {
  document: DocumentDetail
  options: CodingOptions | undefined
  editable: boolean
  saving: boolean
  onSave: (submit: ReviewSubmit) => void
  onDirtyChange?: (dirty: boolean) => void
  onTarget?: (target: FieldTarget | null) => void
  linesNote?: string  // how the lines are sent to the accounting system (decision 73)
  expensesTo?: string  // the system expenses are sent to as expenses (decision 89); else unset
  actions?: ReactNode
}) {
  const { register, control, handleSubmit, setValue, getValues, formState } = useForm<FormValues>({
    defaultValues: toFormValues(document.invoice),
  })
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set())
  const issues = mapIssues(document.issues)
  const verified = new Set(document.verified_fields)
  const corrected = new Map(document.corrections.map((c) => [c.field, c]))
  const documentType = useWatch({ control, name: 'document_type' })

  // Decision 81: the subtotal is the total less the VAT, worked out as they are typed (the
  // server works it out the same way on save).
  const [totalText, vatText] = useWatch({ control, name: ['total', 'vat'] })
  useEffect(() => {
    const total = parseAmount(totalText)
    const subtotal = total === null ? '' : formatScaled(total - (parseAmount(vatText) ?? 0n))
    setValue('subtotal', subtotal.replace(/,/g, ''))
  }, [totalText, vatText, setValue])

  const dirty = formState.isDirty || confirmed.size > 0
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange])

  const [active, setActive] = useState<ActiveField | null>(null)
  const watched: unknown = useWatch({ control, name: active?.name ?? 'vendor_name' })
  const activeValue = useDebounced(active ? String(watched ?? '') : '', LOCATE_DELAY_MS)
  useEffect(() => {
    onTarget?.(active ? { label: active.label, kind: active.kind, value: activeValue } : null)
  }, [active, activeValue, onTarget])

  // The VAT in the box before "No VAT" emptied it, to put back on the way out (decision 106).
  const vatBefore = useRef('')

  /** "Amounts are" chosen: the lines and the VAT box follow it, then Save & re-check runs, so
   * the checks shown are the new ones (decisions 105, 106). */
  function chooseVatType(next: AmountType | '') {
    const before = getValues('amount_type')
    const values = getValues()
    if (next === 'NO_TAX' && before !== 'NO_TAX') vatBefore.current = values.vat
    const aiRead = document.cleared_vat === null ? corrected.get('vat')?.model_value : undefined
    const vatBack = vatBefore.current || (typeof aiRead === 'string' || typeof aiRead === 'number' ? String(aiRead) : '')
    const available = (options?.tax_types ?? []).map((t) => t.tax_type)
    const after = followVatType(values, before, next, available, vatBack)
    setValue('amount_type', next, { shouldDirty: true })
    if (after.vat !== values.vat) setValue('vat', after.vat, { shouldDirty: true })
    after.lines.forEach((line, index) => {
      const was = values.lines[index]
      for (const key of ['tax_type', 'amount', 'unit_price'] as const) {
        if (was && line[key] !== was[key]) setValue(`lines.${index}.${key}`, line[key], { shouldDirty: true })
      }
    })
    if (editable && !saving && next !== before) void handleSubmit(submit)()
  }

  const submit = (values: FormValues) => onSave({ values, confirmed: [...confirmed] })

  function toggleConfirmed(field: string, on: boolean) {
    const next = new Set(confirmed)
    if (on) next.add(field)
    else next.delete(field)
    setConfirmed(next)
  }

  // Read like the paper and the accounting system: the document, its lines, then the amounts
  // under them with the check that they add up.
  const renderSection = (section: Section) => (
    <FoldableSection
      key={section.title}
      title={section.title}
      folded={section.checksOnly === true}
      flagged={section.fields.some((spec) => issues.byField.has(spec.name))}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {section.fields.map((spec) => (
          <HeaderInput
            key={spec.name}
            spec={spec}
            register={register}
            control={control}
            setValue={setValue}
            issues={issues.byField.get(spec.name)}
            verified={verified.has(spec.name)}
            correction={corrected.get(spec.name)}
            cleared={spec.name === 'vat' ? document.cleared_vat : null}
            confirmed={confirmed.has(spec.name)}
            onConfirm={(on) => toggleConfirmed(spec.name, on)}
            onFocus={() => setActive(headerTarget(spec))}
            editable={editable}
          />
        ))}
        {section.title === 'Supplier and document' && documentType === 'CREDIT_NOTE' && (
          <HeaderInput
            spec={{ name: 'original_invoice_ref', kind: 'code' }}
            register={register}
            control={control}
            setValue={setValue}
            issues={issues.byField.get('original_invoice_ref')}
            verified={verified.has('original_invoice_ref')}
            correction={corrected.get('original_invoice_ref')}
            confirmed={confirmed.has('original_invoice_ref')}
            onConfirm={(on) => toggleConfirmed('original_invoice_ref', on)}
            onFocus={() => setActive(headerTarget({ name: 'original_invoice_ref' }))}
            editable={editable}
          />
        )}
      </div>
    </FoldableSection>
  )

  return (
    <form
      aria-label="Review"
      className="space-y-6 rounded-xl border bg-background p-4 shadow-sm sm:p-5"
      onSubmit={handleSubmit(submit)}
    >
      {document.invoice === null && (
        <p className="rounded-lg border border-warning/40 bg-warning-soft p-3 text-sm text-warning">
          The extracted data could not be read. Enter the document by hand.
        </p>
      )}
      <fieldset disabled={!editable} className="space-y-6">
        <IssueSummary issues={document.issues} />

        <section className="grid gap-4 sm:grid-cols-2">
          <SelectField label={FIELD_LABELS.document_type ?? ''} field="document_type" issues={issues.byField.get('document_type')}
            correction={corrected.get('document_type')}
            suggest={editable ? {
              label: (value) => TYPE_LABELS[value as DocumentType] ?? value,
              apply: (value) => setValue('document_type', value as DocumentType, { shouldDirty: true }),
            } : undefined}>
            <Controller
              control={control}
              name="document_type"
              render={({ field }) => (
                <Select value={field.value} onValueChange={field.onChange} disabled={!editable}>
                  <SelectTrigger aria-label="Document type" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(TYPE_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </SelectField>
          <SelectField
            label={FIELD_LABELS.amount_type ?? ''}
            field="amount_type"
            issues={issues.byField.get('amount_type')}
            confirm={editable ? {
              checked: confirmed.has('amount_type'),
              onChange: (on) => toggleConfirmed('amount_type', on),
            } : undefined}
            suggest={editable ? {
              label: (value) => AMOUNT_TYPE_LABELS[value as AmountType] ?? value,
              apply: (value) => chooseVatType(value as AmountType),
            } : undefined}
          >
            <Controller
              control={control}
              name="amount_type"
              render={({ field }) => (
                <Select value={field.value || NONE} disabled={!editable}
                  onValueChange={(v) => chooseVatType(v === NONE ? '' : (v as AmountType))}>
                  <SelectTrigger aria-label="Amounts are" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>Not stated</SelectItem>
                    {Object.entries(AMOUNT_TYPE_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </SelectField>
          {(options?.outlets.length ?? 0) > 0 && (
            <OutletField
              control={control}
              outlets={options?.outlets ?? []}
              issues={issues.byField.get('outlet')}
              editable={editable}
            />
          )}
          {documentType === 'RECEIPT' && expensesTo && (
            <PaidThroughField
              control={control}
              accounts={options?.paid_through ?? []}
              issues={issues.byField.get('paid_through')}
              system={expensesTo}
              editable={editable}
            />
          )}
        </section>

        {renderSection(DOCUMENT)}

        <Lines
          control={control}
          register={register}
          setValue={setValue}
          issues={issues}
          charges={issues.byField.get('total')?.find((i) => i.code === 'total_has_charges')?.charges ?? []}
          options={options}
          coding={document.coding}
          cleaned={document.cleaned_descriptions}
          repaired={document.repaired_unit_prices}
          corrected={corrected}
          editable={editable}
          onFocusField={setActive}
          note={linesNote}
        />

        {renderSection(AMOUNTS)}
        <Totals control={control} />

        {renderSection(CHECKS_ONLY)}
      </fieldset>

      {editable && (
        <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t bg-background py-3">
          <Button type="submit" disabled={saving}>
            <Save aria-hidden />
            {saving ? 'Saving…' : 'Save & re-check'}
          </Button>
          {actions}
          {dirty && (
            <span className="text-sm text-muted-foreground">Unsaved changes</span>
          )}
        </div>
      )}
    </form>
  )
}

function headerTarget(spec: FieldSpec): ActiveField {
  return { name: spec.name, label: FIELD_LABELS[spec.name] ?? spec.name, kind: locateKind(spec) }
}

function HeaderInput({
  spec,
  register,
  control,
  setValue,
  issues,
  verified,
  correction,
  cleared,
  confirmed,
  onConfirm,
  onFocus,
  editable,
}: {
  spec: FieldSpec
  register: UseFormRegister<FormValues>
  control: Control<FormValues>
  setValue: UseFormSetValue<FormValues>
  issues: Issue[] | undefined
  verified: boolean
  correction: Correction | undefined
  cleared?: string | null
  confirmed: boolean
  onConfirm: (on: boolean) => void
  onFocus: () => void
  editable: boolean
}) {
  const id = `field-${spec.name}`
  const level = worst(issues)
  const label = FIELD_LABELS[spec.name] ?? spec.name
  return (
    <div className="space-y-1.5" data-field={spec.name}>
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        {verified && !level && (
          <span className="flex items-center gap-1 text-xs text-success">
            <Check className="size-3" aria-hidden /> Checked
          </span>
        )}
      </div>
      {spec.kind === 'date' ? (
        <Controller
          control={control}
          name={spec.name}
          rules={{ validate: (v) => !v || isIsoDate(String(v)) || 'Not a date' }} // never saved
          render={({ field: f }) => (
            <DateInput
              id={id}
              aria-invalid={level === 'ERROR' || undefined}
              className={cn(level === 'WARNING' && 'border-warning/40 bg-warning-soft')}
              onFocus={onFocus}
              name={f.name}
              ref={f.ref}
              value={String(f.value ?? '')}
              onChange={f.onChange}
              onBlur={f.onBlur}
            />
          )}
        />
      ) : (
      <Input
        id={id}
        type="text"
        inputMode={spec.kind === 'amount' ? 'decimal' : undefined}
        aria-invalid={level === 'ERROR' || undefined}
        readOnly={spec.workedOut}
        tabIndex={spec.workedOut ? -1 : undefined}
        className={cn(
          spec.kind === 'amount' && 'text-right tabular-nums',
          spec.workedOut && 'bg-muted text-muted-foreground',
          level === 'WARNING' && 'border-warning/40 bg-warning-soft',
        )}
        onFocus={onFocus}
        {...register(spec.name)}
      />
      )}
      {spec.workedOut && <p className="text-xs text-muted-foreground">Total less VAT, worked out</p>}
      {correction && <AiRead value={shown(correction.model_value, spec.kind)} />}
      {!correction && cleared && (
        // Decision 52: no supplier TRN and no VAT printed, so the VAT the AI read was cleared.
        <p className="text-xs text-muted-foreground">
          AI read: {cleared}. Cleared: no VAT or supplier VAT registration no is printed, so it is
          not a tax invoice and has no VAT.
        </p>
      )}
      {issues?.map((issue) => (
        <IssueNote key={issue.code} issue={issue}>
          {editable && issue.suggestion && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setValue(spec.name, issue.suggestion ?? '', { shouldDirty: true })}
            >
              Use printed value {shown(issue.suggestion, spec.kind)}
            </Button>
          )}
        </IssueNote>
      ))}
      {editable && level && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={confirmed} onCheckedChange={(on) => onConfirm(on === true)}
            aria-label={`${label} checked against the original`} />
          Checked against the original: it is right
        </label>
      )}
    </div>
  )
}

/** A suggested value for a dropdown (e.g. the VAT type the amounts show, decision 34). */
interface Suggest {
  label: (value: string) => string
  apply: (value: string) => void
}

/** Decision 89: the account an expense was paid through, from the client's synced payment
 * accounts, grouped as its accounting system groups them. Chosen by the checks (the supplier's
 * last account, else the client's usual one) until the accountant picks one. */
function PaidThroughField({
  control,
  accounts,
  issues,
  system,
  editable,
}: {
  control: Control<FormValues>
  accounts: CodingOptions['paid_through']
  issues: Issue[] | undefined
  system: string
  editable: boolean
}) {
  const groups = [...new Set(accounts.map((a) => a.group))]
  return (
    <SelectField label={FIELD_LABELS.paid_through ?? ''} field="paid_through" issues={issues}>
      <Controller
        control={control}
        name="paid_through"
        render={({ field }) => (
          <Select value={field.value || NONE} disabled={!editable}
            onValueChange={(v) => field.onChange(v === NONE ? '' : v)}>
            <SelectTrigger aria-label="Paid through" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>Not chosen</SelectItem>
              {groups.map((group) => (
                <SelectGroup key={group}>
                  <SelectLabel>{group}</SelectLabel>
                  {accounts.filter((a) => a.group === group).map((a) => (
                    <SelectItem key={a.code} value={a.code}>
                      {a.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <p className="text-xs text-muted-foreground">Sent to {system} as an expense paid from this account.</p>
    </SelectField>
  )
}

/** Decision 108: the branch the document belongs to, from the company's outlets in its accounting
 * system. Shown only when it has two or more; set from the run until the accountant picks one. */
function OutletField({
  control,
  outlets,
  issues,
  editable,
}: {
  control: Control<FormValues>
  outlets: CodingOptions['outlets']
  issues: Issue[] | undefined
  editable: boolean
}) {
  return (
    <SelectField label={FIELD_LABELS.outlet ?? ''} field="outlet" issues={issues}>
      <Controller
        control={control}
        name="outlet"
        render={({ field }) => (
          <Select value={field.value || NONE} disabled={!editable}
            onValueChange={(v) => field.onChange(v === NONE ? '' : v)}>
            <SelectTrigger aria-label="Outlet" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>Not chosen</SelectItem>
              {outlets.map((o) => (
                <SelectItem key={o.code} value={o.code}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
    </SelectField>
  )
}

function SelectField({
  label,
  field,
  issues,
  correction,
  suggest,
  confirm,
  children,
}: {
  label: string
  field?: string
  issues: Issue[] | undefined
  correction?: Correction
  suggest?: Suggest
  /** Checked against the original: offered while the field has an issue (decision 84). */
  confirm?: { checked: boolean; onChange: (on: boolean) => void }
  children: ReactNode
}) {
  const before = correction?.model_value
  return (
    <div className="space-y-1.5" data-field={field}>
      <Label>{label}</Label>
      {children}
      {correction && (
        <AiRead value={typeof before === 'string' ? (TYPE_LABELS[before as keyof typeof TYPE_LABELS] ?? before) : 'nothing'} />
      )}
      {issues?.map((issue) => (
        <IssueNote key={issue.code} issue={issue}>
          {suggest && issue.suggestion && (
            <Button type="button" variant="outline" size="xs"
              onClick={() => suggest.apply(issue.suggestion ?? '')}>
              Use: {suggest.label(issue.suggestion)}
            </Button>
          )}
        </IssueNote>
      ))}
      {confirm && issues && issues.length > 0 && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={confirm.checked} onCheckedChange={(on) => confirm.onChange(on === true)}
            aria-label={`${label} checked against the original`} />
          Checked against the original: it is right
        </label>
      )}
    </div>
  )
}

/** What the model read (or the coding step suggested) for a field the accountant changed. */
function AiRead({ value, prefix = 'AI read' }: { value: string; prefix?: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      {prefix}: {value}
    </p>
  )
}

function shown(value: unknown, kind?: FieldSpec['kind']): string {
  if (value === null || value === undefined || value === '') return 'nothing'
  const text = String(value)
  if (kind === 'amount') return formatAmount(text)
  if (kind === 'date') return formatDate(text)
  return text
}

const LINE_FIELD_LABELS: Record<string, string> = {
  description: 'Description',
  qty: 'Quantity',
  unit_price: 'Unit price',
  amount: 'Amount',
  account_code: 'Account',
  tax_type: 'VAT',
}

/** Errors red, warnings amber; a choice still to make (decision 111) blue: nothing is wrong. */
const ISSUE_LOOK = {
  ERROR: { Icon: CircleAlert, color: 'text-destructive', label: 'Error' },
  WARNING: { Icon: TriangleAlert, color: 'text-warning', label: 'Warning' },
  CHOICE: { Icon: CircleDot, color: 'text-info', label: 'To choose' },
} as const

function IssueNote({ issue, prefix, children }: { issue: Issue; prefix?: string; children?: ReactNode }) {
  const { Icon, color, label } = ISSUE_LOOK[issue.severity]
  return (
    <div className={cn('flex flex-wrap items-start gap-1.5 text-xs', color)}>
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-label={label} />
      <span className="flex-1">
        {prefix && <span className="font-medium">{prefix}: </span>}
        {issue.message}
      </span>
      {children}
    </div>
  )
}

/** Every issue at the top, errors first (task 4.15): one with a field is a link that scrolls
 * to the field and focuses it; one about the whole document is shown in full. */
function IssueSummary({ issues }: { issues: Issue[] }) {
  if (issues.length === 0) return null
  const order = { ERROR: 0, CHOICE: 1, WARNING: 2 }
  const sorted = [...issues].sort((a, b) => order[a.severity] - order[b.severity])
  const count = (severity: Issue['severity']) => issues.filter((i) => i.severity === severity).length
  const parts = [
    { n: count('ERROR'), text: (n: number) => `${n} error${n === 1 ? '' : 's'}`, color: 'text-destructive' },
    { n: count('CHOICE'), text: (n: number) => `${n} to choose`, color: 'text-info' },
    { n: count('WARNING'), text: (n: number) => `${n} warning${n === 1 ? '' : 's'}`, color: 'text-warning' },
  ].filter((part) => part.n > 0)
  const blocking = count('ERROR') > 0 ? 'errors must be fixed before approving'
    : count('CHOICE') > 0 ? 'choose before approving' : null
  return (
    <section aria-label="Document issues" className="space-y-2 rounded-lg border p-3">
      <p className="text-sm font-medium">
        {parts.map((part, i) => (
          <span key={part.color}>
            {i > 0 && ' · '}
            <span className={part.color}>{part.text(part.n)}</span>
          </span>
        ))}
        {blocking && <span className="font-normal text-muted-foreground"> · {blocking}</span>}
      </p>
      <ul className="space-y-1">
        {sorted.map((issue) => (
          <li key={`${issue.code}-${issue.field}-${issue.message}`}>
            {issue.field ? (
              <button type="button" className="w-full text-left hover:underline" onClick={() => jumpTo(issue.field ?? '')}>
                <IssueNote issue={issue} prefix={fieldLabel(issue.field)} />
              </button>
            ) : (
              <IssueNote issue={issue} />
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function fieldLabel(field: string): string {
  const line = /^lines\[(\d+)\](?:\.(\w+))?$/.exec(field)
  if (line) {
    const part = line[2] ? ` ${(LINE_FIELD_LABELS[line[2]] ?? line[2]).toLowerCase()}` : ''
    return `Line ${Number(line[1]) + 1}${part}`
  }
  return FIELD_LABELS[field] ?? field
}

/** Scroll to the field an issue is about and focus it (the field, else its line or section). */
function jumpTo(field: string) {
  const tries = [field, field.replace(/\.[^.\]]+$/, ''), field.replace(/\[.*$/, '')]
  for (const name of tries) {
    const target = window.document.querySelector<HTMLElement>(`[data-field="${name}"]`)
    if (!target) continue
    if (target instanceof HTMLDetailsElement) target.open = true
    target.closest('details')?.setAttribute('open', '')
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    target.querySelector<HTMLElement>('input, [role="combobox"], textarea, button')?.focus({ preventScroll: true })
    return
  }
}

function FoldableSection({
  title,
  folded,
  flagged,
  children,
}: {
  title: string
  folded: boolean
  flagged: boolean
  children: ReactNode
}) {
  if (!folded) {
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-muted-foreground">{title}</h3>
        {children}
      </section>
    )
  }
  return (
    <details open={flagged || undefined} className="group space-y-3 rounded-lg border p-3">
      <summary className="cursor-pointer text-sm font-semibold text-muted-foreground">{title}</summary>
      <div className="pt-3">{children}</div>
    </details>
  )
}

/** Live arithmetic while typing, with the server's ±0.01 tolerance; the server re-checks. */
function Totals({ control }: { control: Control<FormValues> }) {
  const [lines, vat, total, amountType] = useWatch({
    control,
    name: ['lines', 'vat', 'total', 'amount_type'],
  })
  const rows: { label: string; ok: boolean | null; detail: string }[] = []

  // As the server: VAT included (or none), the lines make the total; else the total less the
  // VAT (decision 81). No "subtotal + VAT = total": the subtotal is worked out from them.
  const linesSum = lines.length ? sumAmounts(lines.map((line) => line.amount)) : null
  const [all, tax] = [parseAmount(total), parseAmount(vat) ?? 0n]
  const included = amountType === 'INCLUSIVE' || tax === 0n
  const targetName = included ? 'total' : 'subtotal'
  const targetValue = all === null ? null : included ? all : all - tax
  if (linesSum !== null && targetValue !== null) {
    rows.push(compare(`Lines add up to the ${targetName}`, linesSum, targetValue))
  } else if (lines.length) {
    rows.push({ label: 'Lines total', ok: null, detail: 'some amounts are empty or not numbers' })
  }

  if (rows.length === 0) return null

  return (
    <section aria-label="Totals check" className="space-y-1 rounded-lg border p-3 text-sm">
      {rows.map((row) => (
        <div key={row.label} className="flex flex-wrap items-center gap-2">
          {row.ok === true ? (
            <Check className="size-4 text-success" aria-label="Adds up" />
          ) : (
            <CircleAlert className="size-4 text-destructive" aria-label="Does not add up" />
          )}
          <span>{row.label}</span>
          <span className="text-muted-foreground">{row.detail}</span>
        </div>
      ))}
    </section>
  )
}

function compare(label: string, actual: bigint, expected: bigint) {
  const ok = withinTolerance(actual, expected)
  const detail = ok
    ? formatScaled(actual)
    : `${formatScaled(actual)} vs ${formatScaled(expected)}, off by ${formatScaled(actual - expected)}`
  return { label, ok, detail }
}

const SOURCE_HINTS: Record<string, string> = {
  supplier_history: 'From supplier history',
  model: 'AI suggestion',
}

function Lines({
  control,
  register,
  setValue,
  issues,
  options,
  coding,
  cleaned,
  repaired,
  corrected,
  editable,
  onFocusField,
  charges,
  note,
}: {
  control: Control<FormValues>
  register: UseFormRegister<FormValues>
  setValue: UseFormSetValue<FormValues>
  issues: IssueMap
  charges: Charge[]
  options: CodingOptions | undefined
  coding: DocumentDetail['coding']
  cleaned: number
  repaired: number
  corrected: Map<string, Correction>
  editable: boolean
  onFocusField: (field: ActiveField) => void
  note?: string
}) {
  const { fields, append, remove } = useFieldArray({ control, name: 'lines' })
  const [chargesAdded, setChargesAdded] = useState(false)

  /** Task 4.13: the charges the checks found outside the lines become lines (one click). */
  function addCharges() {
    for (const charge of charges) {
      append({ ...emptyLine(), description: charge.label, amount: charge.amount })
    }
    setChargesAdded(true)
  }
  const lineValues = useWatch({ control, name: 'lines' })
  const accounts = options?.accounts ?? []
  const taxTypes = options?.tax_types ?? []

  /** One account or VAT for every line (decision 49): fees go with the goods they came with.
   * Each line can still be changed after. */
  function setAll(name: 'account_code' | 'tax_type', value: string) {
    fields.forEach((_, index) => setValue(`lines.${index}.${name}`, value, { shouldDirty: true }))
  }

  return (
    <section className="space-y-3" aria-label="Lines" data-field="lines">
      <h3 className="text-sm font-semibold text-muted-foreground">Lines</h3>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {cleaned > 0 && (
        // Decision 42: item codes and "5 x" prefixes are removed after reading; never hidden.
        <p className="text-xs text-muted-foreground">
          Item codes or quantity prefixes removed from {cleaned}{' '}
          {cleaned === 1 ? 'description' : 'descriptions'}, as the page shows them in other columns.
        </p>
      )}
      {repaired > 0 && (
        // Decision 44: a unit price worked out from the line total, only when the page proves it.
        <p className="text-xs text-muted-foreground">
          Unit price worked out from the line total on {repaired}{' '}
          {repaired === 1 ? 'line' : 'lines'}: the page prints only each line's total.
        </p>
      )}
      {editable && charges.length > 0 && !chargesAdded && (
        <div role="note" aria-label="Charges outside the lines"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-soft p-3 text-sm">
          <span className="flex-1">
            The total includes {charges.length === 1 ? 'a charge' : 'charges'} printed outside the
            lines:{' '}
            <span className="font-medium">
              {charges.map((c) => `${c.label} ${c.amount}`).join(' · ')}
            </span>
          </span>
          <Button type="button" size="sm" onClick={addCharges}>
            Add {charges.length === 1 ? 'it' : 'them'} as lines
          </Button>
        </div>
      )}
      {fields.length === 0 && <p className="text-sm text-muted-foreground">No lines.</p>}
      {fields.length > 0 && (
        // Column headings, lined up with the boxes below by the same layout: invisible copies
        // of the line number and the remove button take their space. Stacked boxes on narrow
        // screens have no columns, so the headings show from the sm breakpoint only.
        <div aria-hidden className="hidden items-end gap-2 px-3 text-xs font-medium text-muted-foreground sm:flex">
          <span className="invisible">{fields.length}</span>
          <div className="grid flex-1 gap-2 sm:grid-cols-[1fr_5rem_6rem_7rem]">
            <span>Description</span>
            <span className="text-right">Qty</span>
            <span className="text-right">Unit price</span>
            <span className="text-right">Amount</span>
          </div>
          {editable && (
            <Button type="button" variant="ghost" size="icon-sm" tabIndex={-1} className="invisible">
              <Trash2 />
            </Button>
          )}
        </div>
      )}
      {editable && fields.length > 1 && (
        <div role="group" aria-label="All lines" className="grid gap-2 rounded-lg border border-dashed p-3 sm:grid-cols-2">
          <AccountPicker label="Account for all lines" placeholder="Account for all lines" value=""
            accounts={accounts} onChange={(code) => setAll('account_code', code)} />
          <Select value="" onValueChange={(v) => setAll('tax_type', v)}>
            <SelectTrigger aria-label="VAT for all lines" className="w-full">
              <SelectValue placeholder="VAT for all lines" />
            </SelectTrigger>
            <SelectContent>
              {taxTypes.map((t) => (
                <SelectItem key={t.tax_type} value={t.tax_type}>
                  {TAX_TYPE_LABELS[t.tax_type]} ({t.code})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <ol className="space-y-3">
        {fields.map((field, index) => {
          const lineIssues = (name: string) => issues.byLine.get(`${index}.${name}`)
          const account = lineValues[index]?.account_code ?? ''
          const suggested = coding[index]
          const hint =
            suggested && suggested.account_code === account
              ? SOURCE_HINTS[String(suggested.account_source)]
              : undefined
          const focus = (name: 'description' | 'qty' | 'unit_price' | 'amount', label: string) => () =>
            onFocusField({
              name: `lines.${index}.${name}`,
              label: `Line ${index + 1} ${label}`,
              kind: name === 'description' ? 'text' : 'amount',
            })
          return (
            <li key={field.id} aria-label={`Line ${index + 1}`} data-field={`lines[${index}]`} className="space-y-2 rounded-lg border p-3">
              <div className="flex items-start gap-2">
                <span className="pt-2 text-xs text-muted-foreground">{index + 1}</span>
                <div className="grid flex-1 gap-2 sm:grid-cols-[1fr_5rem_6rem_7rem]">
                  <Input aria-label="Description" placeholder="Description"
                    onFocus={focus('description', 'description')} {...register(`lines.${index}.description`)} />
                  <Input aria-label="Quantity" placeholder="Qty" inputMode="decimal" className="text-right tabular-nums"
                    onFocus={focus('qty', 'quantity')} {...register(`lines.${index}.qty`)} />
                  <Input aria-label="Unit price" placeholder="Price" inputMode="decimal" className="text-right tabular-nums"
                    onFocus={focus('unit_price', 'unit price')} {...register(`lines.${index}.unit_price`)} />
                  <Input aria-label="Amount" placeholder="Amount" inputMode="decimal"
                    aria-invalid={worst(lineIssues('amount')) === 'ERROR' || undefined}
                    onFocus={focus('amount', 'amount')}
                    className="text-right tabular-nums" {...register(`lines.${index}.amount`)} />
                  {lineValues[index]?.item_code && (
                    // Decision 82: the printed barcode tells this product from another of the same name.
                    <p className="text-xs text-muted-foreground tabular-nums sm:col-span-4">
                      Barcode {lineValues[index]?.item_code}
                    </p>
                  )}
                </div>
                {editable && (
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove line ${index + 1}`}
                    onClick={() => remove(index)}>
                    <Trash2 />
                  </Button>
                )}
              </div>
              <div className="grid gap-2 pl-5 sm:grid-cols-2">
                <div className="space-y-1">
                  <Controller
                    control={control}
                    name={`lines.${index}.account_code`}
                    render={({ field: f }) => (
                      <AccountPicker label={`Account for line ${index + 1}`} placeholder="Choose an account"
                        clearLabel="Choose an account" value={f.value ?? ''} onChange={f.onChange}
                        accounts={accounts}
                        suggested={typeof suggested?.account_code === 'string' ? suggested.account_code : undefined}
                        disabled={!editable} invalid={worst(lineIssues('account_code')) === 'ERROR'} />
                    )}
                  />
                  {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
                </div>
                <Controller
                  control={control}
                  name={`lines.${index}.tax_type`}
                  render={({ field: f }) => (
                    <Select value={f.value || NONE} disabled={!editable}
                      onValueChange={(v) => f.onChange(v === NONE ? '' : v)}>
                      <SelectTrigger aria-label={`VAT for line ${index + 1}`} className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>Choose VAT</SelectItem>
                        {taxTypes.map((t) => (
                          <SelectItem key={t.tax_type} value={t.tax_type}>
                            {TAX_TYPE_LABELS[t.tax_type]} ({t.code})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
              {[...(issues.byLine.get(String(index)) ?? []),
                ...['description', 'qty', 'unit_price', 'amount', 'account_code', 'tax_type']
                  .flatMap((name) => lineIssues(name) ?? [])].map((issue) => (
                <IssueNote key={`${issue.code}-${issue.field}`} issue={issue} />
              ))}
              {Object.entries(LINE_FIELD_LABELS).map(([name, label]) => {
                const correction = corrected.get(`lines[${index}].${name}`)
                if (!correction) return null
                const code = name === 'account_code' || name === 'tax_type'
                const value = shown(correction.model_value, name === 'description' ? undefined : 'amount')
                return (
                  <AiRead key={name} prefix={`${label}: ${code ? 'suggested' : 'AI read'}`}
                    value={code ? shown(correction.model_value) : value} />
                )
              })}
            </li>
          )
        })}
      </ol>
      {editable && (
        <Button type="button" variant="outline" size="sm" onClick={() => append(emptyLine())}>
          <Plus aria-hidden />
          Add line
        </Button>
      )}
    </section>
  )
}
