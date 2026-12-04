import { describe, expect, it } from 'vitest'
import {
  boundBotItemActivityMarksWithoutSnapshot,
  retainBotItemActivityMarks,
  type BotItemActivityMark
} from './bot-item-activity-marks'
import {
  advanceBotItemIntentFence,
  applyBotItemReadEdit,
  botItemsReadWatermark,
  isBotItemIntentStale,
  isBotItemMarkCovered,
  isBotItemMarkUnread,
  type BotItemNeedsYouRow
} from './bot-item-read-state'

const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60_000

function row(uid: string, ol: number, extra: Partial<BotItemNeedsYouRow> = {}): BotItemNeedsYouRow {
  return {
    uid,
    lastActivityAt: NOW - 1000,
    snoozedUntil: null,
    othersLastEventId: ol,
    ...extra
  }
}

describe('isBotItemMarkUnread and isBotItemMarkCovered (S1)', () => {
  it.each<[string, number, number | null, BotItemActivityMark | undefined, boolean, boolean]>([
    // name, ol, cursor, mark, unread, covered
    ['a legacy host without a cursor: every item is a to-do', 5, null, undefined, true, false],
    ['a cursor of 0 has seen nothing yet', 5, 0, undefined, true, false],
    ['only the owner acted', 0, 0, undefined, false, true],
    ['above the cursor, never read', 12, 10, undefined, true, false],
    ['above the cursor, read here', 12, 10, { seen: 12 }, false, false],
    ['above the cursor, an older read', 12, 10, { seen: 11 }, true, false],
    ['at the cursor', 10, 10, undefined, false, true],
    ['under the cursor, re-marked unread', 8, 10, { unread: 8 }, true, false],
    [
      'a manual unread on an older event is superseded',
      12,
      10,
      { unread: 9, seen: 12 },
      false,
      false
    ],
    ['cleared at its event', 12, 10, { cleared: 12, unread: 12 }, false, false],
    ['cleared before a newer event', 13, 10, { cleared: 12 }, true, false]
  ])('%s', (_name, ol, cursor, mark, unread, covered) => {
    expect(isBotItemMarkUnread(ol, cursor, mark)).toBe(unread)
    expect(isBotItemMarkCovered(ol, cursor, mark)).toBe(covered)
  })
})

describe('botItemsReadWatermark (S1)', () => {
  const latest = 60

  it('stops one below the oldest unread counted item, or at the newest event when none is', () => {
    const rows = [row('a', 10), row('b', 20), row('c', 30)]
    expect(botItemsReadWatermark(rows, latest, NOW, undefined, {}, 0)).toBe(9)
    expect(botItemsReadWatermark(rows, latest, NOW, undefined, { a: { seen: 10 } }, 0)).toBe(19)
    const allRead = { a: { seen: 10 }, b: { seen: 20 }, c: { seen: 30 } }
    expect(botItemsReadWatermark(rows, latest, NOW, undefined, allRead, 0)).toBe(60)
  })

  it('takes e0 when the oldest unread is e1, and never blocks on an item only the owner touched', () => {
    expect(botItemsReadWatermark([row('a', 1)], latest, NOW, undefined, {}, 0)).toBe(0)
    expect(botItemsReadWatermark([row('a', 0)], latest, NOW, undefined, {}, 0)).toBe(60)
  })

  it('passes snoozed, stale, cleared and read items', () => {
    const rows = [
      row('snoozed', 10, { snoozedUntil: NOW + 1000 }),
      row('stale', 11, { lastActivityAt: NOW - 6 * DAY }),
      row('cleared', 12),
      row('read', 13)
    ]
    const marks = { cleared: { cleared: 12 }, read: { seen: 13 } }
    expect(botItemsReadWatermark(rows, latest, NOW, undefined, marks, 0)).toBe(60)
    // Never stale: the same idle item counts.
    expect(botItemsReadWatermark(rows, latest, NOW, 'never', marks, 0)).toBe(10)
  })
})

describe('applyBotItemReadEdit (S1)', () => {
  const snapshot = { rows: [row('a', 10), row('b', 20)], latest: 25 }

  it('never lowers the cursor, caps an explicit one, and never passes the newest event', () => {
    // A manual unread under the cursor blocks at 9, but the cursor never goes back below 22.
    const unreadBelow = { itemsSeen: 22, itemActivityMarks: { a: { unread: 10 } } }
    expect(applyBotItemReadEdit(unreadBelow, snapshot, NOW, {})).toBeNull()
    expect(applyBotItemReadEdit({ itemsSeen: 15 }, snapshot, NOW, {})).toEqual({
      itemActivityMarks: {},
      itemsSeen: 19
    })
    expect(applyBotItemReadEdit({}, snapshot, NOW, { seenEventId: 40 })).toEqual({
      itemActivityMarks: {},
      itemsSeen: 9
    })
    const allRead = { a: { seen: 10 }, b: { seen: 20 } }
    expect(
      applyBotItemReadEdit({}, snapshot, NOW, {
        marks: allRead,
        seenEventId: 40
      })
    ).toEqual({
      itemActivityMarks: {},
      itemsSeen: 25
    })
  })

  it('reads every counted item up to through, dropping a covered manual unread and keeping a clear', () => {
    const rows = [row('a', 10), row('b', 20), row('c', 30)]
    const current = {
      itemsSeen: 5,
      itemActivityMarks: {
        a: { unread: 10, cleared: 10 },
        b: { unread: 20 },
        c: { unread: 30 }
      }
    }
    expect(
      applyBotItemReadEdit(current, { rows, latest: 30 }, NOW, {
        readAll: { through: 20 }
      })
    ).toEqual({
      itemActivityMarks: { a: { cleared: 10 }, c: { unread: 30 } },
      itemsSeen: 29
    })
  })

  it('bounds without a snapshot and leaves the cursor', () => {
    expect(
      applyBotItemReadEdit({ itemsSeen: 3 }, null, NOW, {
        marks: { a: { seen: 10 } }
      })
    ).toEqual({ itemActivityMarks: { a: { seen: 10 } }, itemsSeen: 3 })
  })
})

describe('retainBotItemActivityMarks (S1)', () => {
  it('keeps only what still decides something, for live items only', () => {
    const live = new Map([
      ['dead-seen', 11],
      ['covered', 8],
      ['read', 12],
      ['superseded-unread', 14],
      ['unread', 15],
      ['stale-clear', 16],
      ['clear', 17]
    ])
    const union = {
      'dead-seen': { seen: 10 },
      covered: { seen: 8 },
      read: { seen: 12 },
      'superseded-unread': { unread: 13 },
      unread: { unread: 15 },
      'stale-clear': { cleared: 15 },
      clear: { cleared: 17, seen: 17 },
      closed: { seen: 30 },
      named: { cleared: 40 }
    }
    expect(retainBotItemActivityMarks(union, live, 9, new Set(['named']))).toEqual({
      read: { seen: 12 },
      unread: { unread: 15 },
      clear: { cleared: 17, seen: 17 },
      named: { cleared: 40 }
    })
  })

  it('past 500 evicts seen-only, then cleared, then unread, by ol, the smaller uid first on a tie', () => {
    const live = new Map<string, number>()
    const union: Record<string, BotItemActivityMark> = {}
    for (let index = 0; index < 497; index++) {
      const uid = `keep-${String(index).padStart(3, '0')}`
      live.set(uid, 1000 + index)
      union[uid] = { seen: 1000 + index }
    }
    live.set('unread', 5).set('cleared', 5).set('tie-a', 7).set('tie-b', 7).set('seen-low', 6)
    Object.assign(union, {
      unread: { unread: 5 },
      cleared: { cleared: 5 },
      'tie-a': { seen: 7 },
      'tie-b': { seen: 7 },
      'seen-low': { seen: 6 }
    })
    const kept = retainBotItemActivityMarks(union, live, 0, new Set())
    expect(Object.keys(kept)).toHaveLength(500)
    expect(kept['seen-low']).toBeUndefined()
    expect(kept['tie-a']).toBeUndefined()
    expect(kept['tie-b']).toEqual({ seen: 7 })
    expect(kept.cleared).toEqual({ cleared: 5 })
    expect(kept.unread).toEqual({ unread: 5 })
  })

  it('without a snapshot keeps every named mark and evicts the same mark on a tie', () => {
    const union: Record<string, BotItemActivityMark> = {}
    const named = new Set<string>()
    for (let index = 0; index < 499; index++) {
      const uid = `named-${String(index).padStart(3, '0')}`
      union[uid] = { seen: 1 }
      named.add(uid)
    }
    union['tie-a'] = { seen: 7 }
    union['tie-b'] = { seen: 7 }
    const bounded = boundBotItemActivityMarksWithoutSnapshot(union, named)
    expect(Object.keys(bounded)).toHaveLength(500)
    expect(bounded['tie-a']).toBeUndefined()
    expect(bounded['tie-b']).toEqual({ seen: 7 })
    expect(bounded['named-000']).toEqual({ seen: 1 })
    // The same tie, judged on a snapshot: the same uid goes.
    const live = new Map<string, number>([...named].map((uid) => [uid, 1]))
    live.set('tie-a', 7).set('tie-b', 7)
    const marks = Object.fromEntries([...named].map((uid) => [uid, { unread: 1 }]))
    const retained = retainBotItemActivityMarks(
      { ...marks, 'tie-a': { seen: 7 }, 'tie-b': { seen: 7 } },
      live,
      0,
      new Set()
    )
    expect(retained['tie-a']).toBeUndefined()
    expect(retained['tie-b']).toEqual({ seen: 7 })
  })

  it('without a snapshot keeps unread, then cleared, then seen-only, the highest event first', () => {
    const union: Record<string, BotItemActivityMark> = {}
    for (let index = 0; index < 498; index++) {
      union[`u-${String(index).padStart(3, '0')}`] = { unread: 100 + index }
    }
    Object.assign(union, {
      clear: { cleared: 3 },
      'seen-high': { seen: 90 },
      'seen-low': { seen: 2 }
    })
    const bounded = boundBotItemActivityMarksWithoutSnapshot(union, new Set())
    expect(Object.keys(bounded)).toHaveLength(500)
    expect(bounded.clear).toEqual({ cleared: 3 })
    expect(bounded['seen-high']).toEqual({ seen: 90 })
    expect(bounded['seen-low']).toBeUndefined()
  })
})

describe('a raised cursor never turns a read item unread (S3)', () => {
  const marks: (BotItemActivityMark | undefined)[] = [
    undefined,
    { seen: 4 },
    { seen: 7 },
    { unread: 6 },
    { cleared: 6 },
    { seen: 9, unread: 6 }
  ]
  it.each([0, 1, 4, 6, 7, 9])('for ol %i', (ol) => {
    for (const mark of marks) {
      for (const c1 of [0, 3, 6, 8]) {
        for (const c2 of [c1, c1 + 1, c1 + 4, 12]) {
          if (isBotItemMarkUnread(ol, c1, mark)) {
            continue
          }
          // The host drops a `seen` the raised cursor covers.
          let compacted = mark
          if (mark?.seen !== undefined && mark.seen <= c2) {
            const { seen: _covered, ...rest } = mark
            compacted = Object.keys(rest).length > 0 ? rest : undefined
          }
          expect(isBotItemMarkUnread(ol, c2, compacted)).toBe(false)
        }
      }
    }
  })
})

describe('the intent fence', () => {
  it('refuses only an older Mark all read from the same client, and keeps the 8 latest clients', () => {
    let fence = advanceBotItemIntentFence(undefined, { client: 'win', seq: 5 }) ?? undefined
    expect(isBotItemIntentStale(fence, { client: 'win', seq: 4 })).toBe(true)
    expect(isBotItemIntentStale(fence, { client: 'win', seq: 5 })).toBe(true)
    expect(isBotItemIntentStale(fence, { client: 'win', seq: 6 })).toBe(false)
    expect(isBotItemIntentStale(fence, { client: 'phone', seq: 1 })).toBe(false)
    expect(advanceBotItemIntentFence(fence, { client: 'win', seq: 3 })).toBeNull()
    for (let index = 0; index < 8; index++) {
      fence = advanceBotItemIntentFence(fence, { client: `c${index}`, seq: 1 }) ?? fence
    }
    expect(Object.keys(fence ?? {})).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'])
  })
})
