/**
 * Stellar RPC source for SEP-41 token movements (issues #24 and #165).
 *
 * Reads `transfer`, `mint`, `burn` and `clawback` contract events from an RPC
 * endpoint, decodes their base64 XDR ScVals and normalises them through the
 * transport-independent `normalizeTokenEvents()` helper.
 *
 * Design decisions:
 * - Reusable across accounts: the account to match comes from `PullRequest`,
 *   never from the constructor.
 * - SAC / SEP-11 asset events (a trailing `CODE:ISSUER` topic) are skipped with
 *   one warning per token, because Horizon already records those movements.
 *   That covers every SAC shape: `transfer` (from, to, asset), `mint` and
 *   `clawback` (one or two addresses, then the asset: CAP-67 dropped the admin
 *   topic CAP-46-6 had) and `burn` (from, asset).
 * - A topic the decoder cannot read (for example a protocol 23 claimable-balance
 *   or liquidity-pool address) is never the watched account, so an event
 *   between other accounts is skipped whatever its topics hold.
 * - Unknown event names are skipped; a *known* event with an unreadable value
 *   fails closed so a partial replay cannot silently drop money.
 * - No more than 25 tokens: at most 5 contracts per filter and 5 filters.
 * - `limit` caps the movements in a page, but the two sides of a transfer to
 *   oneself always travel together, so such a page can hold one more. The
 *   cursor stops at the last event read, never past one the page left out.
 */

import type { NewMovement } from '../../model/index.js'
import { contractAsset } from '../../money/index.js'
import { parseMuxedAddress } from '../../strkey.js'
import type { PullRequest, PullResult } from '../../ingest/source.js'
import {
  UnknownEventError,
  normalizeTokenEvents,
  type NormalizeEventContext,
  type RawContractEvent,
} from '../events/normalize.js'
import type { RpcEvent, StellarRpcLike } from './client.js'
import { ScValDecodeError, decodeAmount, decodeTopic, isSep11AssetTopic, ledgerOfEventId } from './scval.js'

export interface TokenConfig {
  /** C... contract id. */
  id: string
  /** Token decimals, used to turn the i128's smallest units into exact `Money`. */
  decimals: number
  /** Optional ledger floor; RPC retention is used when absent. */
  historyStartLedger?: number
}

export interface RpcSourceContext {
  /** Stellar network passphrase, recorded on every movement. */
  network: string
}

export interface RpcTokenEventsSourceOptions extends RpcSourceContext {
  /** An RPC client, which may be a FakeRpc backed by recorded fixtures. */
  client: StellarRpcLike
  /** Watched token contracts. No more than 25. */
  tokens: readonly TokenConfig[]
  /** Source name recorded on movements. Default: `rpc`. */
  source?: string
  /** Warnings for skipped SAC events and other non-fatal conditions. */
  onWarning?: (message: string) => void
  /** Fail if more than this many tokens are watched. Default: 25. */
  maxTokens?: number
}

export interface FetchMovementsResult {
  readonly movements: readonly NewMovement[]
  readonly cursor: string | null
  readonly caughtUp: boolean
}

/** Base64 ScVal topic constants for the first topic of each event. */
const TOPIC = {
  transfer: 'AAAADwAAAAh0cmFuc2Zlcg==',
  mint: 'AAAADwAAAARtaW50',
  burn: 'AAAADwAAAARidXJu',
  clawback: 'AAAADwAAAAhjbGF3YmFjaw==',
} as const

/** Five topic patterns: plain and SAC transfers plus the three supply events. */
const EVENT_TOPICS: readonly (readonly string[])[] = [
  [TOPIC.transfer, '*', '*'],
  [TOPIC.transfer, '*', '*', '*'],
  [TOPIC.mint, '*'],
  [TOPIC.burn, '*'],
  [TOPIC.clawback, '*'],
]

type EventName = keyof typeof TOPIC

/**
 * Where a Stellar Asset Contract puts its SEP-11 asset topic, after the
 * address topics: CAP-67 shapes first, then the CAP-46-6 ones with an admin.
 */
const SAC_ASSET_TOPIC: Readonly<Record<EventName, readonly number[]>> = {
  transfer: [3], // transfer, from, to, asset
  mint: [2, 3], // mint, to, asset | mint, admin, to, asset
  burn: [2], // burn, from, asset
  clawback: [2, 3], // clawback, from, asset | clawback, admin, from, asset
}

const EVENT_NAMES: Readonly<Record<string, EventName>> = {
  [TOPIC.transfer]: 'transfer',
  [TOPIC.mint]: 'mint',
  [TOPIC.burn]: 'burn',
  [TOPIC.clawback]: 'clawback',
}

export class RpcTokenEventsSource {
  readonly name: string
  readonly network: string

  private readonly client: StellarRpcLike
  private readonly tokens: readonly TokenConfig[]
  private readonly byId: Map<string, TokenConfig>
  private readonly onWarning: (message: string) => void
  private readonly warnedSac = new Set<string>()

  constructor(opts: RpcTokenEventsSourceOptions) {
    const max = opts.maxTokens ?? 25
    if (opts.tokens.length > max) throw new Error(`too many tokens: at most ${max} per RPC source`)
    for (const token of opts.tokens) {
      if (!/^C[A-Z2-7]{55}$/.test(token.id)) throw new Error(`invalid token contract id: ${token.id}`)
      if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 18) {
        throw new Error(`invalid decimals for ${token.id}: ${token.decimals}`)
      }
    }
    this.name = opts.source ?? 'rpc'
    this.network = opts.network
    this.client = opts.client
    this.tokens = opts.tokens
    this.byId = new Map(opts.tokens.map((t) => [t.id, t]))
    this.onWarning = opts.onWarning ?? (() => {})
  }

  async pull(request: PullRequest): Promise<PullResult> {
    if (this.tokens.length === 0) return { movements: [], cursor: request.cursor, caughtUp: true }

    const health = await this.client.getHealth()
    const cursorLedger = request.cursor === null ? null : ledgerOfEventId(request.cursor)
    if (cursorLedger === null && request.cursor !== null) {
      throw new Error(`invalid RPC cursor: ${request.cursor}`)
    }
    if (cursorLedger !== null && cursorLedger < health.oldestLedger) {
      return {
        movements: [],
        cursor: request.cursor,
        caughtUp: false,
        gap: {
          reason: 'stale_cursor',
          cursorLedger,
          elderLedger: health.oldestLedger,
          firstLedger: health.oldestLedger,
        },
      }
    }

    const firstLedger = cursorLedger ?? Math.min(...this.tokens.map((t) => t.historyStartLedger ?? health.oldestLedger))
    const startLedger = Math.max(firstLedger, health.oldestLedger)
    const filters = chunk(this.tokens, 5).map((group) => ({
      type: 'contract' as const,
      contractIds: group.map((t) => t.id),
      topics: EVENT_TOPICS.map((t) => [...t]),
    }))

    const response = await this.client.getEvents({
      ...(cursorLedger === null ? { startLedger } : {}),
      filters,
      xdrFormat: 'base64',
      pagination: {
        ...(request.cursor === null ? {} : { cursor: request.cursor }),
        limit: request.limit,
      },
    })

    const movements: NewMovement[] = []
    // The last event that was ingested or deliberately skipped. The cursor
    // never moves past an event the page left out.
    let lastEventId: string | null = null
    let stoppedShort = false
    for (const event of response.events) {
      if (movements.length >= request.limit) {
        stoppedShort = true
        break
      }
      const token = this.byId.get(event.contractId)
      if (token === undefined) {
        lastEventId = event.id
        continue
      }
      // EVENT_NAMES is keyed by the first topic's XDR, as sent in the filter, not by its decoded symbol.
      const name = EVENT_NAMES[event.topic[0] ?? '']
      if (name === undefined) {
        lastEventId = event.id
        continue // an unrelated contract event, not an error
      }
      const read = event.topic.map(readTopic)
      if (!isWatched(read, request.account)) {
        lastEventId = event.id
        continue
      }
      const topics = checkShape(name, read, event, token, this.onWarning, this.warnedSac)
      if (topics === null) {
        lastEventId = event.id
        continue
      }
      // Decoded only once the event is ours: a transfer between two other
      // accounts must not be able to stop this account's sync.
      const decoded = decodeAmount(event.value)

      const raw: RawContractEvent = {
        id: event.id,
        contractId: event.contractId,
        topics,
        amount: decoded.amount,
        ...(decoded.toMuxedId === null ? {} : { toMuxedId: decoded.toMuxedId }),
        ledger: event.ledger,
        txHash: event.txHash,
        occurredAt: new Date(event.ledgerClosedAt),
      }
      const ctx: NormalizeEventContext = {
        tenantId: request.tenantId,
        network: this.network,
        source: this.name,
        account: baseAccount(request.account),
        assetId: contractAsset(token.id),
        decimals: token.decimals,
      }
      const produced = normalizeTokenEvents([raw], ctx)
      // Keep a transfer's debit and credit together: never persist one side.
      // A transfer to oneself that alone exceeds the limit still goes into an
      // empty page whole, or the cursor could never move past it.
      if (movements.length > 0 && movements.length + produced.length > request.limit) {
        stoppedShort = true
        break
      }
      movements.push(...produced)
      lastEventId = event.id
    }

    movements.sort((a, b) => a.externalId.localeCompare(b.externalId))
    // RPC's own cursor covers the whole page, so it is used only when every
    // event in the page was read.
    const lastCursor = stoppedShort ? (lastEventId ?? request.cursor) : (lastEventId ?? response.cursor)
    const processedLedger = lastCursor === null ? null : ledgerOfEventId(lastCursor)
    const tip = response.latestLedger ?? health.latestLedger

    return {
      movements,
      cursor: lastCursor,
      // A page cut short, or a full page from RPC, may have more events at the tip.
      caughtUp: !stoppedShort && response.events.length < request.limit && processedLedger !== null && processedLedger >= tip,
    }
  }
}

/**
 * A topic as the normaliser compares it (muxed addresses as their base
 * account), or null when the decoder cannot read it. An unreadable topic is
 * not an address the decoder knows, so it is never the watched account.
 */
function readTopic(base64: string): string | null {
  try {
    return baseAccount(decodeTopic(base64))
  } catch (err) {
    if (err instanceof ScValDecodeError) return null
    throw err
  }
}

/** True when at least one address topic belongs to the requested account. */
function isWatched(topics: readonly (string | null)[], account: string): boolean {
  return topics.slice(1, 3).some((value) => value === baseAccount(account))
}

/**
 * Validate the shape of a known event that involves the watched account and
 * return its topics, or null to skip it (the SAC / SEP-11 case).
 */
function checkShape(
  name: EventName,
  topics: readonly (string | null)[],
  event: RpcEvent,
  token: TokenConfig,
  onWarning: (message: string) => void,
  warnedSac: Set<string>,
): string[] | null {
  const last = topics.length - 1
  const trailing = topics[last]
  if (SAC_ASSET_TOPIC[name].includes(last) && typeof trailing === 'string' && isSep11AssetTopic(trailing)) {
    if (!warnedSac.has(token.id)) {
      warnedSac.add(token.id)
      onWarning(`${name} events for ${token.id} include a SEP-11 asset topic; Horizon records these`)
    }
    return null
  }
  const shown = (i: number): string => topics[i] ?? event.topic[i] ?? ''
  const id = event.id
  if (topics.length > 3) throw shapeError(id, `${name} event has an unreadable 4th topic: ${shown(3)}`)
  const minimum = name === 'transfer' ? 3 : 2
  if (topics.length < minimum) throw shapeError(id, `${name} event is missing an address topic`)
  for (let i = 1; i < topics.length; i++) assertAddress(topics[i] ?? null, shown(i), id)
  return topics.map((topic) => topic ?? '')
}

function shapeError(id: string, message: string): UnknownEventError {
  const event: RawContractEvent = {
    id,
    contractId: '',
    topics: [],
    amount: 0n,
    ledger: 0,
    txHash: null,
    occurredAt: new Date(0),
  }
  return new UnknownEventError(event, message)
}

function assertAddress(value: string | null, shown: string, id: string): void {
  if (value !== null && (/^[GC][A-Z2-7]{55}$/.test(value) || /^M[A-Z2-7]{68}$/.test(value))) return
  throw shapeError(id, `event has an unreadable address topic: ${shown}`)
}

/** Movements carry G... accounts even when the RPC topic was M.... */
function baseAccount(value: string): string {
  if (!value.startsWith('M')) return value
  try {
    return parseMuxedAddress(value).account
  } catch {
    return value
  }
}

function chunk<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += size) out.push([...values.slice(i, i + size)])
  return out
}
