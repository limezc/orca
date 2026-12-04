import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { BotItemsStore } from '../../../bots/bot-items-store'
import { BotsDbWorkerClient } from '../../../bots/db-worker/bots-db-worker-client'
import {
  closeBotsDbStores,
  handleBotsDbRequest
} from '../../../bots/db-worker/bots-db-worker-entry'
import SyncDatabase from '../../../sqlite/sync-database'
import { inProcessWorker } from '../../../worker-threads/in-process-worker.test-fixture'
import { BOT_ITEMS_OWNER_METHODS } from './bots-items-owner-methods'
import {
  ACTOR,
  BOT_ID,
  openReadStateHost,
  type ReadStateHost
} from './bots-items-owner-read-state.test-fixture'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

function host(): ReadStateHost {
  const opened = openReadStateHost()
  cleanups.push(() => opened.dispose())
  return opened
}

it('sends one bots notice per changing read-state edit and none for a no-op', async () => {
  const h = host()
  const [a, b] = await h.needsYou(2)
  await h.opened({})
  expect(h.notices()).toBe(1)
  await h.opened({})
  await h.mark({ marks: {} })
  expect(h.notices()).toBe(1)
  await h.mark({ marks: { [b.uid]: { seen: b.ol } } })
  expect(h.notices()).toBe(2)
  await h.mark({ marks: { [b.uid]: { seen: b.ol } } })
  expect(h.notices()).toBe(2)
  await h.opened({ readAll: { through: `e${a.ol}` } })
  expect(h.notices()).toBe(3)
})

it("reads a bot's snapshot with a seek to its Needs you rows and the newest event with one key seek", () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-items-snapshot-plan-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'bot-items.sqlite')
  BotItemsStore.open(file).dispose()
  const db = new SyncDatabase(file)
  cleanups.push(() => db.close())
  const plan = (sql: string, ...args: string[]) =>
    db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...args)
      .map((row) => String(row.detail))
      .join('\n')
  const rows = plan(
    `SELECT uid, last_activity_at, snoozed_until, others_last_event_id FROM items
       WHERE owner_bot_id = ? AND status = 'needs_you'`,
    BOT_ID
  )
  // A seek to this bot's Needs you rows on either bot-scoped index; never a scan of every item.
  expect(rows).toMatch(/^SEARCH items USING (COVERING )?INDEX idx_items_\w+ \(owner_bot_id=\?/)
  expect(rows).not.toContain('SCAN')
  expect(plan('SELECT MAX(id) AS latest FROM item_events')).not.toContain('SCAN')
})

// Seeds 101 items one add at a time through the real bots DB worker: slow on a loaded runner.
it('reads up to 100 open items in one store read, and pages past that (H17)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-items-open-pages-'))
  const client = new BotsDbWorkerClient(inProcessWorker(handleBotsDbRequest).factory)
  cleanups.push(() => {
    client.dispose()
    closeBotsDbStores()
    rmSync(dir, { recursive: true, force: true })
  })
  let reads = 0
  const remote = client.items(join(dir, 'bot-items.sqlite'), (op, run) => {
    if (op === 'list') {
      reads += 1
    }
    return run()
  })
  const list = BOT_ITEMS_OWNER_METHODS.find((method) => method.name === 'bots.items.owner.list')!
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the list handler reads only these runtime fields.
  const handler = list.handler as (
    params: unknown,
    context: unknown
  ) => Promise<{ items: unknown[] }>
  const context = {
    runtime: {
      bots: { assertEnabled: () => {}, list: () => [] },
      botItems: {
        store: () => remote,
        views: async (items: unknown[]) => items
      }
    }
  }
  const openItems = async (count: number) => {
    reads = 0
    const answer = await handler(list.params.parse({ botId: BOT_ID }), context)
    expect(answer.items).toHaveLength(count)
    return reads
  }
  for (let index = 0; index < 100; index++) {
    await remote.add(
      {
        ownerBotId: BOT_ID,
        chatId: ACTOR.chatId,
        source: { kind: 'chat', title: null },
        title: `Open ${index}`,
        status: 'working',
        links: []
      },
      ACTOR
    )
  }
  // The open items, then the first Closed page.
  expect(await openItems(100)).toBe(2)
  await remote.add(
    {
      ownerBotId: BOT_ID,
      chatId: ACTOR.chatId,
      source: { kind: 'chat', title: null },
      title: 'Open 100',
      status: 'working',
      links: []
    },
    ACTOR
  )
  expect(await openItems(101)).toBe(3)
}, 60_000)
