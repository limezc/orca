// One read-state call on a bot: a snapshot of its Needs you items, then the edit applied in the bot's
// serialized update against the cursor and marks as saved. An item write between the two (any write, on any
// bot: the generation is host-wide) makes the snapshot stale, so the edit retries on a fresh one.
import type { Bot } from '../../shared/bot-types'
import type { BotHostUpdates } from '../../shared/rpc-contract/bots-params'
import {
  advanceBotItemIntentFence,
  applyBotItemReadEdit,
  isBotItemIntentStale,
  type BotItemIntent,
  type BotItemReadEdit,
  type BotItemsNeedsYouSnapshot
} from '../../shared/bots/bot-item-read-state'
import { BotItemError } from './bot-item-error'
import { BotItemReadReconciler } from './bot-item-read-reconciler'

/** Snapshots tried before a call gives up on a consistent one. */
export const BOT_ITEM_READ_EDIT_ATTEMPTS = 3

export type BotItemReadEditRequest = BotItemReadEdit & {
  intent?: BotItemIntent
}

export type BotItemReadEditHost = {
  snapshot: (botId: string) => Promise<BotItemsNeedsYouSnapshot>
  /** Bumped before every item write is sent to the bots DB worker, which runs calls in order. */
  writes: { readonly value: number }
  /** The bot's serialized update: the edit reads the bot as saved; null writes nothing. */
  update: (botId: string, edit: (bot: Bot) => BotHostUpdates | null) => Promise<Bot>
}

/** The bot's update for one call, or null when it changes nothing; refuses a Mark all read its own client
 *  already followed with a newer call, so a late one never clears a later Unread. */
export function botItemReadUpdates(
  bot: Bot,
  snapshot: BotItemsNeedsYouSnapshot | null,
  now: number,
  request: BotItemReadEditRequest
): BotHostUpdates | null {
  const { intent, ...edit } = request
  if (intent && edit.readAll && isBotItemIntentStale(bot.itemIntentFence, intent)) {
    throw new BotItemError(
      'item_changed',
      'A newer change to these items came first. Try Mark all read again.'
    )
  }
  const change = applyBotItemReadEdit(bot, snapshot, now, edit)
  const fence = intent ? advanceBotItemIntentFence(bot.itemIntentFence, intent) : null
  if (!change && !fence) {
    return null
  }
  return { ...change, ...(fence ? { itemIntentFence: fence } : {}) }
}

export type BotItemSnapshotEditOutcome =
  | { kind: 'applied'; bot: Bot }
  | { kind: 'collided' }
  | { kind: 'stopped' }

/**
 * Up to three snapshot-based tries. The generation is read before each snapshot and compared inside the
 * serialized update, at apply time, with `now` taken there too, so a snooze that ends or an item that goes stale
 * meanwhile is judged as of the write. `alive` lets a background caller stop between steps.
 */
export async function editBotItemReadsOnSnapshot(
  host: BotItemReadEditHost,
  botId: string,
  request: BotItemReadEditRequest,
  alive: () => boolean = () => true
): Promise<BotItemSnapshotEditOutcome> {
  for (let attempt = 0; attempt < BOT_ITEM_READ_EDIT_ATTEMPTS; attempt++) {
    const generation = host.writes.value
    const snapshot = await host.snapshot(botId)
    if (!alive()) {
      return { kind: 'stopped' }
    }
    const tried: { outcome: 'applied' | 'collided' | 'stopped' } = {
      outcome: 'applied'
    }
    const bot = await host.update(botId, (current) => {
      if (!alive()) {
        tried.outcome = 'stopped'
        return null
      }
      if (host.writes.value !== generation) {
        tried.outcome = 'collided'
        return null
      }
      return botItemReadUpdates(current, snapshot, Date.now(), request)
    })
    if (tried.outcome === 'stopped' || !alive()) {
      return { kind: 'stopped' }
    }
    if (tried.outcome === 'applied') {
      return { kind: 'applied', bot }
    }
  }
  return { kind: 'collided' }
}

/** What runs a bot's reconcile later, once a call fell back to an edit without a snapshot. */
export type BotItemReadFollowUp = {
  settle: (botId: string) => void
  schedule: (botId: string) => void
}

/**
 * A client's read-state call. Mark all read with no consistent snapshot after three tries is refused with
 * `item_changed` and nothing applied; a visit or MARK applies its marks without moving the cursor, bounded
 * without judging relevance, and a reconcile later moves the cursor.
 */
export async function editBotItemReads(
  host: BotItemReadEditHost,
  followUp: BotItemReadFollowUp,
  botId: string,
  request: BotItemReadEditRequest
): Promise<Bot> {
  const outcome = await editBotItemReadsOnSnapshot(host, botId, request)
  if (outcome.kind === 'applied') {
    followUp.settle(botId)
    return outcome.bot
  }
  if (request.readAll) {
    throw new BotItemError('item_changed', 'Items changed while marking them read. Try again.')
  }
  const bot = await host.update(botId, (current) =>
    botItemReadUpdates(current, null, Date.now(), request)
  )
  followUp.schedule(botId)
  return bot
}

/** A host's read-state edits on its bots' items, and the reconciles they leave pending. */
export class BotItemReadEdits {
  private reconciler: BotItemReadReconciler

  constructor(
    private readonly host: BotItemReadEditHost,
    private readonly warn: (error: unknown) => void = () => {}
  ) {
    this.reconciler = this.newReconciler()
  }

  edit(botId: string, request: BotItemReadEditRequest): Promise<Bot> {
    return editBotItemReads(this.host, this.reconciler, botId, request)
  }

  /** Bots waiting for a reconcile. */
  get pendingReconciles(): number {
    return this.reconciler.pending
  }

  botDeleted(botId: string): void {
    this.reconciler.cancel(botId)
  }

  /** The items store closed: nothing pending runs again, and the next store starts with none pending. */
  storeClosed(): void {
    this.reconciler.stop()
    this.reconciler = this.newReconciler()
  }

  stop(): void {
    this.reconciler.stop()
  }

  private newReconciler(): BotItemReadReconciler {
    return new BotItemReadReconciler(
      async (botId, alive) => (await editBotItemReadsOnSnapshot(this.host, botId, {}, alive)).kind,
      this.warn
    )
  }
}
