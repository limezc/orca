import { expect, it } from 'vitest'
import {
  mergeBotItemActivityMarks,
  normalizeBotItemActivityMarksByUid
} from './bot-item-activity-marks'
import { BotSchema } from './bot-record-schemas'

it('keeps a read forward-only unless the bot cursor covers it and the write drops it', () => {
  const stored = { a: { seen: 200 }, b: { seen: 50 } }
  const next = mergeBotItemActivityMarks(
    stored,
    // a: a stale device's clear without the read; b: a device pruning a read the cursor covers.
    { a: { cleared: 300 }, b: { cleared: 60 } },
    100
  )
  expect(next).toEqual({ a: { cleared: 300, seen: 200 }, b: { cleared: 60 } })
  expect(mergeBotItemActivityMarks(next, { a: { seen: 150 } }, 100).a).toEqual({ seen: 200 })
  expect(mergeBotItemActivityMarks(next, { a: null }, 100).a).toBeUndefined()
})

it('salvages a host record mark by mark, and reads an absent or malformed record as unsupported (P1)', () => {
  const record = {
    'u-1': { seen: 5 },
    'u-2': { cleared: 7, extra: 1 },
    'u-3': { seen: -1 }
  }
  expect(normalizeBotItemActivityMarksByUid(record)).toEqual({
    'u-1': { seen: 5 },
    'u-2': { cleared: 7 }
  })
  for (const value of [undefined, null, 'marks', 3, [{ seen: 5 }]]) {
    expect(normalizeBotItemActivityMarksByUid(value)).toBeUndefined()
  }
  const bot = BotSchema.parse({
    id: 'b1',
    name: 'Bot',
    hostId: 'local',
    folder: 'bot',
    folderWorkspaceId: 'fw',
    agent: 'codex',
    avatar: null,
    paused: false,
    notifications: {
      needsPermission: true,
      taskComplete: true,
      couldNotFinish: true
    },
    members: [],
    slack: null,
    createdAt: 1,
    updatedAt: 1,
    itemActivityMarks: record
  })
  expect(bot.itemActivityMarks).toEqual({
    'u-1': { seen: 5 },
    'u-2': { cleared: 7 }
  })
})
