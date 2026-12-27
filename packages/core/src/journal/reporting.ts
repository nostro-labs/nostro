/**
 * Splitting an entry's value in a reporting currency over its lines so that
 * the converted entry still balances. Shared by the CSV, QuickBooks and Xero
 * exports.
 *
 * The rule (docs/journal.md, "Reporting currency"):
 *
 * - Lines are converted in groups that balance in their own asset: one
 *   entity's lines of one asset when they balance on their own, otherwise all
 *   of the entry's lines of that asset.
 * - Each side of a group is converted as a whole: its total is converted
 *   once, then split over the side's lines in proportion to their amounts by
 *   largest remainder. Each line gets the whole units of its exact share; the
 *   units left over go one each to the lines with the largest fractions, the
 *   earlier line first on a tie.
 *
 * A group's debits equal its credits, so both of its sides convert to the same
 * amount, and the entry, like every entity's balanced lines, still balances.
 */
import type { JournalLine } from '../model/index.js'

/** `part / whole` of `amount`, rounded half away from zero. */
export function proportion(part: bigint, amount: bigint, whole: bigint): bigint {
  if (whole === 0n) return 0n
  const negative = amount < 0n
  const magnitude = negative ? -amount : amount
  const value = (part * magnitude * 2n + whole) / (2n * whole)
  return negative ? -value : value
}

/** Split `amount` over `sizes` (which add up to `total`) by largest remainder. */
function split(sizes: readonly bigint[], total: bigint, amount: bigint): bigint[] {
  if (total === 0n) return sizes.map(() => 0n)
  if (amount < 0n) return split(sizes, total, -amount).map((share) => -share)
  const quotients = sizes.map((size) => (size * amount) / total)
  const remainders = sizes.map((size) => (size * amount) % total)
  let leftover = amount - quotients.reduce((sum, q) => sum + q, 0n)
  const order = sizes.map((_, i) => i).sort((a, b) => {
    const diff = remainders[b]! - remainders[a]!
    return diff > 0n ? 1 : diff < 0n ? -1 : a - b
  })
  // Fewer units are left over than there are lines, so each line takes at most one.
  for (let i = 0; leftover > 0n; i++, leftover -= 1n) quotients[order[i]!]! += 1n
  return quotients
}

const signed = (line: JournalLine): bigint => (line.side === 'debit' ? line.amount.raw : -line.amount.raw)

/**
 * One reporting amount per line, by the rule above. `convert` turns a side
 * total, in the asset of `line`, into reporting units.
 */
export function balancedShares(
  lines: readonly JournalLine[],
  convert: (line: JournalLine, total: bigint) => bigint,
): bigint[] {
  const assetKey = (line: JournalLine) => JSON.stringify([line.amount.asset, line.amount.decimals])
  const byEntity = new Map<string, number[]>()
  for (const [i, line] of lines.entries()) {
    const key = JSON.stringify([line.amount.asset, line.amount.decimals, line.entityId ?? null])
    byEntity.set(key, [...(byEntity.get(key) ?? []), i])
  }
  const groups: number[][] = []
  const pooled = new Map<string, number[]>()
  for (const group of byEntity.values()) {
    if (group.reduce((sum, i) => sum + signed(lines[i]!), 0n) === 0n) {
      groups.push(group)
    } else {
      const key = assetKey(lines[group[0]!]!)
      pooled.set(key, [...(pooled.get(key) ?? []), ...group].sort((a, b) => a - b))
    }
  }
  groups.push(...pooled.values())

  const shares = lines.map(() => 0n)
  for (const group of groups) {
    for (const side of ['debit', 'credit'] as const) {
      const indices = group.filter((i) => lines[i]!.side === side)
      if (indices.length === 0) continue
      const sizes = indices.map((i) => lines[i]!.amount.raw)
      const total = sizes.reduce((sum, size) => sum + size, 0n)
      const parts = split(sizes, total, convert(lines[indices[0]!]!, total))
      for (const [j, i] of indices.entries()) shares[i] = parts[j]!
    }
  }
  return shares
}
