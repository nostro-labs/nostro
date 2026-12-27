/**
 * The journal as CSV: one row per line, RFC 4180, CRLF line endings.
 *
 * Amounts are exact decimal strings in the debit or credit column, never
 * floats. Text cells that a spreadsheet would treat as a formula (starting
 * with `=`, `+`, `-`, `@`, tab or carriage return) are prefixed with `'`,
 * because references and account codes come from users and these files are
 * opened in spreadsheets. Payer-controlled memo text is never written.
 */
import { csvCell, csvRow } from '../csv.js'
import type { JournalEntry, MovementValuation } from '../model/index.js'
import type { AssetId } from '../money/index.js'
import { Money, NATIVE } from '../money/index.js'
import type { Store } from '../store/index.js'
import { balancedShares, proportion } from './reporting.js'
import { JournalRounder } from './round.js'

export const journalCsvCell = csvCell
export const journalCsvRow = csvRow

/**
 * A journal export in a reporting currency met an entry it cannot convert: a
 * movement with no stored valuation, a stored price with a zero denominator,
 * or an entry with no movement and no manual price for one of its assets.
 */
export class ReportingPriceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReportingPriceError'
  }
}

/** Dimension columns must not shadow a fixed CSV column. */
export function assertDimensionColumns(dimensions: readonly string[]): void {
  const fixed = new Set<string>(JOURNAL_CSV_COLUMNS)
  for (const name of dimensions) {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('Dimension names must be non-empty strings.')
    if (fixed.has(name)) throw new Error(`Dimension ${JSON.stringify(name)} is already a CSV column.`)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new Error(`Dimension ${JSON.stringify(name)} is not a valid column name.`)
  }
  if (new Set(dimensions).size !== dimensions.length) throw new Error('Dimension names must be unique.')
}

export const JOURNAL_CSV_COLUMNS = [
  'entry_id',
  'seq',
  'kind',
  'posted_at',
  'effective_at',
  'description',
  'line_no',
  'account',
  'entity',
  'role',
  'asset',
  'debit',
  'credit',
  'movement_id',
  'tx_hash',
  'expectation_reference',
  'exception_id',
  'exception_code',
  'value',
  'value_asset',
] as const

export const JOURNAL_CSV_REPORTING_COLUMNS = [
  'reporting_asset',
  'reporting_debit',
  'reporting_credit',
  'price',
  'price_source',
] as const

/** A manually-supplied price for a movement or entry that has no stored valuation. */
export interface ManualPrice {
  /** The full asset id this price applies to, e.g. `native` or `USDC:GA5Z...` */
  readonly asset: AssetId
  /** Price as a decimal string, e.g. "0.10" meaning 1 unit of asset = 0.10 reporting units. */
  readonly price: string
}

export interface JournalCsvOptions {
  readonly store: Store
  readonly tenantId: string
  /** Export only lines belonging to this entity. */
  readonly entityId?: string
  /** Entries effective on or after this instant. */
  readonly from?: Date
  /** Entries effective strictly before this instant. */
  readonly to?: Date
  /** Entries read per page. Default 500. */
  readonly pageSize?: number
  /** Internal upper bound used to keep a multi-pass export on one journal snapshot. */
  readonly throughSeq?: number
  /** Export entries with a journal sequence greater than this. */
  readonly afterSeq?: number
  /** Target decimal places for exact, balanced rounding. Omit for unchanged output. */
  readonly decimals?: number
  /** Metadata keys to read as dimensions. Each key becomes a column named after it. */
  readonly dimensions?: readonly string[]
  /**
   * When true, convert every entry's amounts to the reporting currency using
   * stored valuations. Adds reporting_asset, reporting_debit, reporting_credit,
   * price, and price_source columns. Entries with no movement (manual, opening,
   * account moves) need a matching entry in `manualPrices` unless all their
   * lines are already denominated in `reportingAsset`. A movement without a
   * stored valuation stops the export.
   */
  readonly inReportingCurrency?: boolean
  /**
   * The reporting currency asset id. Required when inReportingCurrency is true.
   * Lines already denominated in this asset use price 1/1.
   */
  readonly reportingAsset?: AssetId
  /**
   * Target decimal places for the reporting amounts. Defaults to 2.
   * Each entry is rounded independently (largest-remainder), so debits equal credits.
   */
  readonly reportingDecimals?: number
  /**
   * Manual prices for entries with no movement (manual entries, openings,
   * account moves). Keyed by the base asset id. If an entry without a movement
   * has lines not in the reporting asset and no manual price is supplied, the
   * export stops with an error.
   */
  readonly manualPrices?: readonly ManualPrice[]
}

async function* journalEntryPages(options: JournalCsvOptions, includeBeforeFrom = false): AsyncGenerator<JournalEntry[]> {
  const { store, tenantId } = options
  const pageSize = options.pageSize ?? 500
  let afterSeq = includeBeforeFrom ? undefined : options.afterSeq
  for (;;) {
    const page = await store.listJournalEntries({
      tenantId,
      ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
      limit: pageSize,
      ...(afterSeq === undefined ? {} : { afterSeq }),
      ...(includeBeforeFrom || options.from === undefined ? {} : { effectiveFrom: options.from }),
      ...(options.to === undefined ? {} : { effectiveBefore: options.to }),
    })
    if (page.length === 0) return
    yield page
    if (page.length < pageSize) return
    afterSeq = page[page.length - 1]!.seq
  }
}

/** Read the matching journal entries in bounded pages. */
export async function* journalEntries(options: JournalCsvOptions, includeBeforeFrom = false): AsyncGenerator<JournalEntry> {
  for await (const page of journalEntryPages(options, includeBeforeFrom)) {
    for (const entry of page) {
      if (options.throughSeq !== undefined && entry.seq > options.throughSeq) return
      yield entry
    }
  }
}

function selected(entry: JournalEntry, options: JournalCsvOptions): boolean {
  if (options.afterSeq !== undefined && entry.seq <= options.afterSeq) return false
  if (options.from !== undefined && entry.effectiveAt < options.from) return false
  if (options.to !== undefined && entry.effectiveAt >= options.to) return false
  if (options.entityId !== undefined && !entry.lines.some((line) => (line.entityId ?? null) === options.entityId)) return false
  return true
}

/**
 * The entries an export writes. Without `decimals` these are the stored
 * entries. With it, every entry up to `throughSeq` is read in `seq` order,
 * whatever its date or entity, and rounded before the filters apply, so an
 * entry has one rounded form in every export. Memory grows with the number of
 * accounts, not entries.
 */
export async function* journalExportEntries(options: JournalCsvOptions): AsyncGenerator<JournalEntry> {
  if (options.decimals === undefined) {
    yield* journalEntries(options)
    return
  }
  const rounder = new JournalRounder(options.decimals)
  const { store, tenantId } = options
  const pageSize = options.pageSize ?? 500
  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listJournalEntries({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    for (const original of page) {
      if (options.throughSeq !== undefined && original.seq > options.throughSeq) return
      const entry = rounder.round(original)
      if (selected(original, options)) yield entry
    }
    if (page.length < pageSize) return
    afterSeq = page[page.length - 1]!.seq
  }
}

async function* chunks(entries: AsyncGenerator<JournalEntry>, size: number): AsyncGenerator<JournalEntry[]> {
  let chunk: JournalEntry[] = []
  for await (const entry of entries) {
    chunk.push(entry)
    if (chunk.length >= size) {
      yield chunk
      chunk = []
    }
  }
  if (chunk.length > 0) yield chunk
}

/** Parse a decimal price string into a { n, d } fraction at the given decimal scale. */
function parseManualPrice(priceStr: string, reportingDecimals: number): { n: bigint; d: bigint; source: string } {
  // Parse as a Money value at the reporting scale to get an exact bigint.
  // We use NATIVE as a dummy asset id since we only care about the raw integer.
  const money = Money.parse(priceStr, NATIVE, reportingDecimals)
  // price as n/d where d = 10^reportingDecimals, n = raw
  return { n: money.raw, d: 10n ** BigInt(reportingDecimals), source: 'manual' }
}

/** Convert a line's raw amount in its asset to raw units in the reporting asset. */
function convertLineRaw(
  lineRaw: bigint,
  lineDecimals: number,
  priceN: bigint,
  priceD: bigint,
  reportingDecimals: number,
): bigint {
  if (priceD === 0n) throw new ReportingPriceError('Price denominator cannot be zero')
  const numScale = 10n ** BigInt(reportingDecimals)
  const denScale = 10n ** BigInt(lineDecimals)
  const num = lineRaw * numScale * priceN
  const den = denScale * priceD
  return (num + den / 2n) / den
}

function formatReportingAmount(raw: bigint, decimals: number): string {
  const neg = raw < 0n
  const abs = neg ? -raw : raw
  const digits = abs.toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, digits.length - decimals)
  const fraction = digits.slice(digits.length - decimals)
  const body = decimals === 0 ? whole : `${whole}.${fraction}`
  return neg ? `-${body}` : body
}

/** The CSV, header first, a row at a time; suitable for streaming large ledgers. */
export async function* journalCsvRows(options: JournalCsvOptions): AsyncGenerator<string> {
  const { store, tenantId } = options
  const dimColumnNames = options.dimensions ?? []
  assertDimensionColumns(dimColumnNames)
  const inReporting = options.inReportingCurrency === true
  const reportingDecimals = options.reportingDecimals ?? 2
  const reportingAsset = options.reportingAsset

  if (inReporting && reportingAsset === undefined) {
    throw new Error('inReportingCurrency requires reportingAsset to be set.')
  }

  const allColumns = [
    ...JOURNAL_CSV_COLUMNS,
    ...(inReporting ? JOURNAL_CSV_REPORTING_COLUMNS : []),
    ...dimColumnNames,
  ]
  yield journalCsvRow(allColumns.map((c) => c))

  // Build a map from asset id to manual price fraction.
  const manualPriceMap = new Map<AssetId, { n: bigint; d: bigint; source: string }>()
  if (inReporting && options.manualPrices !== undefined) {
    for (const mp of options.manualPrices) {
      manualPriceMap.set(mp.asset, parseManualPrice(mp.price, reportingDecimals))
    }
  }

  for await (const page of chunks(journalExportEntries(options), options.pageSize ?? 500)) {
    const movementIds = [...new Set(page.flatMap((entry) => entry.movementId === null ? [] : [entry.movementId]))]
    const expectationIds = [...new Set(page.flatMap((entry) => entry.lines.flatMap((line) => line.expectationId === null ? [] : [line.expectationId])))]
    const exceptionIds = [...new Set(page.flatMap((entry) => entry.lines.flatMap((line) => line.exceptionId === null ? [] : [line.exceptionId])))]
    const [movements, expectations, exceptions] = await Promise.all([
      store.listMovements({ tenantId, ids: movementIds }),
      store.listExpectations({ tenantId, ids: expectationIds }),
      store.listExceptions({ tenantId, ids: exceptionIds }),
    ])
    const txHash = new Map(movements.map((movement) => [movement.id, movement.txHash]))
    const reference = new Map(expectations.map((expectation) => [expectation.id, expectation.reference]))
    const codes = new Map(exceptions.map((exception) => [exception.id, exception.code]))

    // Fetch valuations for all movements in this page.
    const valuations = new Map(await Promise.all(movementIds.map(async (id) => [id, await store.getValuation(tenantId, id)] as const)))

    // Compute the value (line's share) and value_asset for each entry.
    // Also compute reporting amounts if inReporting is set.
    // We pre-compute per-entry reporting distributions below.

    // Map: movementId -> { lineShares: bigint[], reportingShares: bigint[] | null, valuation }
    type EntryReportingData = {
      valuation: MovementValuation | null
      lineShares: (bigint | null)[] // per line index, raw in valuation.value.asset scale; null = no valuation
      reportingShares: (bigint | null)[] // per line index, raw at reportingDecimals; null = no reporting
      priceStr: string | null
      priceSource: string | null
    }

    const entryReportingData = new Map<string, EntryReportingData>()

    for (const entry of page) {
      const valuation = entry.movementId !== null ? (valuations.get(entry.movementId) ?? null) : null

      // Compute value (line's share of the stored valuation).
      // The valuation.value is the total for the whole movement (all lines of this asset).
      // A single entry has lines all with the same asset (guaranteed by I3).
      // We distribute valuation.value.raw across lines proportional to their amounts.
      let lineShares: (bigint | null)[]
      let reportingShares: (bigint | null)[]
      let priceStr: string | null = null
      let priceSource: string | null = null

      if (valuation !== null) {
        // The valuation.value is the total for the movement (= debit total = credit total).
        // Each side of the entry is split in proportion to its lines' amounts. The
        // denominator is the debit total (= credit total = movement amount), NOT
        // the sum of all line amounts (which would double-count).
        const debitTotal = entry.lines.reduce((sum, line) => line.side === 'debit' ? sum + line.amount.raw : sum, 0n)
        const movementTotal = debitTotal > 0n ? debitTotal : entry.lines.reduce((sum, line) => sum + line.amount.raw, 0n)
        const valuationRaw = valuation.value.raw
        lineShares = balancedShares(entry.lines, (_line, total) => proportion(total, valuationRaw, movementTotal))

        if (inReporting) {
          // Distribute the total reporting value across lines proportional to their amounts.
          let reportingTotalRaw: bigint
          if (valuation.value.decimals === reportingDecimals && valuation.reportingAsset === reportingAsset) {
            reportingTotalRaw = valuation.value.raw
          } else if (valuation.reportingAsset === reportingAsset) {
            // Scale the valuation to the target reportingDecimals.
            const scaleDiff = reportingDecimals - valuation.value.decimals
            if (scaleDiff >= 0) {
              reportingTotalRaw = valuation.value.raw * 10n ** BigInt(scaleDiff)
            } else {
              reportingTotalRaw = valuation.value.raw / 10n ** BigInt(-scaleDiff)
            }
          } else {
            // The valuation is for a different reporting asset — recompute from price.
            reportingTotalRaw = convertLineRaw(
              movementTotal,
              entry.lines[0]!.amount.decimals,
              valuation.priceNumerator,
              valuation.priceDenominator,
              reportingDecimals,
            )
          }
          reportingShares = balancedShares(entry.lines, (_line, total) => proportion(total, reportingTotalRaw, movementTotal))
          priceStr = `${valuation.priceNumerator}/${valuation.priceDenominator}`
          priceSource = valuation.priceSource
        } else {
          reportingShares = entry.lines.map(() => null)
        }
      } else {
        // No valuation — no line shares.
        lineShares = entry.lines.map(() => null)

        if (inReporting) {
          // For entries with no movement (manual, opening, account move), require
          // a manual price or that all lines are already in the reporting asset.
          const assets = new Set(entry.lines.map((l) => l.amount.asset))
          const needsConversion = [...assets].filter((a) => a !== reportingAsset)

          // Check that all assets needing conversion have a manual price.
          const missing = needsConversion.filter((a) => !manualPriceMap.has(a))
          if (missing.length > 0) {
            if (entry.movementId !== null) {
              // Movement without a valuation: collect all such and throw later.
              throw new ReportingPriceError(
                `Movement ${entry.movementId} has no valuation; run nostro value or valueMovements() first. ` +
                  `Entry: ${entry.id}`,
              )
            }
            throw new ReportingPriceError(
              `Entry ${entry.id} has no movement and no manual price for asset(s) ${missing.sort().join(', ')}; ` +
                `pass --price <ASSET>=<decimal> for each.`,
            )
          }

          // Each side of each asset is converted as a whole, so the entry balances.
          reportingShares = balancedShares(entry.lines, (line, total) => {
            if (line.amount.asset === reportingAsset) {
              // Already in reporting currency: convert to reportingDecimals scale.
              const scaleDiff = reportingDecimals - line.amount.decimals
              return scaleDiff >= 0 ? total * 10n ** BigInt(scaleDiff) : total / 10n ** BigInt(-scaleDiff)
            }
            const mp = manualPriceMap.get(line.amount.asset)!
            return convertLineRaw(total, line.amount.decimals, mp.n, mp.d, reportingDecimals)
          })
          // Determine representative price/source for the row.
          if (needsConversion.length === 1) {
            const mp = manualPriceMap.get(needsConversion[0]!)!
            priceStr = `${mp.n}/${mp.d}`
            priceSource = mp.source
          } else if (needsConversion.length > 1) {
            priceStr = 'mixed'
            priceSource = 'manual'
          } else {
            priceStr = '1/1'
            priceSource = 'identity'
          }
        } else {
          reportingShares = entry.lines.map(() => null)
        }
      }

      entryReportingData.set(entry.id, { valuation, lineShares, reportingShares, priceStr, priceSource })
    }

    // Before emitting rows, check for missing valuations in reporting currency mode.
    if (inReporting) {
      const missing: string[] = []
      for (const entry of page) {
        if (entry.movementId !== null) {
          const val = valuations.get(entry.movementId)
          if (val === undefined || val === null) {
            missing.push(entry.movementId)
          }
        }
      }
      if (missing.length > 0) {
        const first20 = missing.slice(0, 20)
        throw new ReportingPriceError(
          `${missing.length} movement(s) have no valuation; run valueMovements() first. ` +
            `First ${first20.length}: ${first20.join(', ')}`,
        )
      }
    }

    const expectationMetadatas = new Map(expectations.map((expectation) => [expectation.id, expectation.metadata]))

    for (const entry of page) {
      const erd = entryReportingData.get(entry.id)!
      for (const [i, line] of entry.lines.entries()) {
        if (options.entityId !== undefined && line.entityId !== options.entityId) continue
        const expectationId = line.expectationId ?? null
        const amount = line.amount.toString()
        const dimCells: string[] = []
        for (const dim of dimColumnNames) {
          const frozen = line.dimensions ?? null
          const metadata =
            frozen ?? (expectationId === null ? undefined : expectationMetadatas.get(expectationId)) ?? {}
          const val = metadata[dim] ?? ''
          dimCells.push(journalCsvCell(val, true))
        }

        // value: line's share of the stored valuation (or empty).
        const lineShareRaw = erd.lineShares[i] ?? null
        const valuation = erd.valuation
        const valueStr: string | null = (lineShareRaw !== null && valuation !== null)
          ? (() => {
              const shareDecimals = valuation.value.decimals
              const digits = lineShareRaw.toString().padStart(shareDecimals + 1, '0')
              const whole = digits.slice(0, digits.length - shareDecimals)
              const fraction = digits.slice(digits.length - shareDecimals)
              return shareDecimals === 0 ? whole : `${whole}.${fraction}`
            })()
          : null
        const valueAssetStr: string | null = (lineShareRaw !== null && valuation !== null) ? valuation.reportingAsset : null

        // reporting amounts
        const reportingShareRaw = erd.reportingShares[i] ?? null
        const reportingCells: string[] = []
        if (inReporting) {
          if (reportingShareRaw !== null) {
            const repStr = formatReportingAmount(reportingShareRaw, reportingDecimals)
            reportingCells.push(
              journalCsvCell(reportingAsset!),                                        // reporting_asset
              journalCsvCell(line.side === 'debit' ? repStr : null),                 // reporting_debit
              journalCsvCell(line.side === 'credit' ? repStr : null),                // reporting_credit
              journalCsvCell(erd.priceStr),                                          // price
              journalCsvCell(erd.priceSource),                                       // price_source
            )
          } else {
            reportingCells.push(
              journalCsvCell(null), journalCsvCell(null), journalCsvCell(null),
              journalCsvCell(null), journalCsvCell(null),
            )
          }
        }

        yield journalCsvRow([
          journalCsvCell(entry.id),
          journalCsvCell(entry.seq),
          journalCsvCell(entry.kind),
          journalCsvCell(entry.postedAt.toISOString()),
          journalCsvCell(entry.effectiveAt.toISOString()),
          journalCsvCell(entry.description, true),
          journalCsvCell(i + 1),
          journalCsvCell(line.account, true),
          journalCsvCell(line.entityId ?? null),
          journalCsvCell(line.role),
          journalCsvCell(line.amount.asset),
          journalCsvCell(line.side === 'debit' ? amount : null),
          journalCsvCell(line.side === 'credit' ? amount : null),
          journalCsvCell(entry.movementId),
          journalCsvCell(entry.movementId === null ? null : (txHash.get(entry.movementId) ?? null)),
          journalCsvCell(line.expectationId === null ? null : (reference.get(line.expectationId) ?? null), true),
          journalCsvCell(line.exceptionId),
          journalCsvCell(line.exceptionId === null ? null : (codes.get(line.exceptionId) ?? null)),
          journalCsvCell(valueStr),
          journalCsvCell(valueAssetStr),
          ...reportingCells,
          ...dimCells,
        ])
      }
    }
  }
}

/** The whole CSV as one string. Prefer `journalCsvRows` for large ledgers. */
export async function journalCsv(options: JournalCsvOptions): Promise<string> {
  let out = ''
  for await (const line of journalCsvRows(options)) out += line
  return out
}
