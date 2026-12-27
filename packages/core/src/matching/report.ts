import type { Store } from '../store/store.js'
import type { Movement } from '../model/types.js'

export interface MatchingReportParams {
  readonly store: Store
  readonly tenantId: string
  readonly from?: Date
  readonly to?: Date
}

export interface MatchingBucket {
  payments: number
  automatic: number
  manual: number
  ignored: number
  open: number
}

export interface MatchingReport {
  readonly tenantId: string
  readonly from: Date | null
  readonly to: Date | null
  /** Keyed by `direction:asset`; counts are never summed across assets. */
  readonly buckets: Readonly<Record<string, MatchingBucket>>
}

function bucketFor(buckets: Record<string, MatchingBucket>, key: string): MatchingBucket {
  return (buckets[key] ??= {
    payments: 0,
    automatic: 0,
    manual: 0,
    ignored: 0,
    open: 0,
  })
}

export function classify(movement: Movement): keyof Omit<MatchingBucket, 'payments'> {
  switch (movement.disposition) {
    case 'allocated':
      return 'automatic'
    case 'partial':
    case 'exception':
      return 'manual'
    case 'ignored':
      return 'ignored'
    default:
      return 'open'
  }
}

/** How many movement ids one internal-transfer link query names. */
const LINK_BATCH = 200

/** Movements reconcile linked as an internal transfer between the tenant's own accounts. */
async function internalTransferIds(store: Store, tenantId: string, movements: readonly Movement[]): Promise<Set<string>> {
  const ids = movements.filter((m) => m.kind === 'transfer').map((m) => m.id)
  const linked = new Set<string>()
  for (let i = 0; i < ids.length; i += LINK_BATCH) {
    for (const link of await store.listInternalTransferLinks({ tenantId, movementIds: ids.slice(i, i + LINK_BATCH) })) {
      for (const id of link.movementIds) linked.add(id)
    }
  }
  return linked
}

/**
 * Reports settlement outcomes by direction and asset for the period, using
 * the movement's occurredAt (from inclusive, to exclusive). Fees and internal
 * transfers (both legs of an `InternalTransferLink`, docs/matching.md) stay out of
 * the rates (issue #202): neither is a payment to match.
 */
export async function matchingReport(params: MatchingReportParams): Promise<MatchingReport> {
  const movements = await params.store.listMovements({
    tenantId: params.tenantId,
    ...(params.from ? { occurredFrom: params.from } : {}),
    ...(params.to ? { occurredBefore: params.to } : {}),
  })
  const internal = await internalTransferIds(params.store, params.tenantId, movements)

  const buckets: Record<string, MatchingBucket> = {}
  for (const movement of movements) {
    if (movement.kind === 'fee' || internal.has(movement.id)) continue
    const key = `${movement.direction}:${movement.amount.asset}`
    const bucket = bucketFor(buckets, key)
    bucket.payments += 1
    bucket[classify(movement)] += 1
  }

  return {
    tenantId: params.tenantId,
    from: params.from ?? null,
    to: params.to ?? null,
    buckets,
  }
}
