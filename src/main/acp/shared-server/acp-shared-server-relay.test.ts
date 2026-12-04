import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DaemonRequestTimeoutError } from '../../daemon/protocol/daemon-errors'
import type { DaemonClient } from '../../daemon/transport/client/daemon-client'
import {
  installProviderRelayRoute,
  takeProviderRelayRunPlacement
} from '../../provider-relay/app-provider-relays'
import {
  pinProviderRelayFront,
  ProviderRelayFrontMovedError,
  takeProviderRelayFrontPin
} from '../../provider-relay/provider-relay-front-pins'
import { KeptProviderRelayUnreachableError } from '../../provider-relay/provider-relay-kept-rebind'
import { ACP_KEPT_TEMP_OWNER_FILE, parseAcpKeptTempOwner } from '../launch/acp-kept-temp-folders'
import { AcpLaunchGate } from '../launch/acp-launch-gate'
import { AcpSharedServerPool } from './acp-shared-server-pool'
import { acpSharedRelayAgent } from './acp-shared-server-relay'

const tempDirs: string[] = []

vi.mock('../../daemon/executable-host/macos/daemon-mac-code-identity', () => ({
  inspectMacProcessCodeIdentity: async () => ({ identity: 'resolved' })
}))
vi.mock(import('../../provider-relay/provider-relay-exit-probes'), async (importOriginal) => ({
  ...(await importOriginal()),
  provenGone: async () => false
}))

afterEach(async () => {
  installProviderRelayRoute(null)
  takeProviderRelayFrontPin('chat-front-pinned')
  takeProviderRelayRunPlacement('chat-1')
  takeProviderRelayRunPlacement('chat-2')
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  )
}

type FakeRelayDaemon = {
  client: DaemonClient
  emitExit: (relayId: string, code?: number | null) => void
  disconnect: () => void
  closeCalls: string[]
  spawnCalls: { chatKey: string; agent: string; env: Record<string, string> }[]
}

function createFakeRelayDaemon(
  options: {
    instance?: string
    pid?: number
    startedAtMs?: number
    spawnMode?: 'ok' | 'timeout' | 'refused'
    closeProvesExit?: boolean
    omitExitEvent?: boolean
    firstAttachTreeUnproven?: boolean
    onBeforeSpawnReply?: () => Promise<void>
  } = {}
): FakeRelayDaemon {
  const instance = options.instance ?? 'daemon-inst-1'
  const daemonPid = options.pid ?? process.pid
  const startedAtMs = options.startedAtMs ?? 123_456
  const eventListeners = new Set<(event: unknown) => void>()
  const disconnectListeners = new Set<(explicit: boolean) => void>()
  const closeCalls: string[] = []
  const spawnCalls: { chatKey: string; agent: string; env: Record<string, string> }[] = []
  let connected = true
  let nextRelay = 1

  const emitEvent = (event: string, sessionId: string, payload: unknown): void => {
    for (const listener of eventListeners) {
      listener({ type: 'event', event, sessionId, payload })
    }
  }

  const rawClient = {
    isConnected: () => connected,
    ensureConnectedWithin: async () => connected,
    ensureConnected: async () => {
      if (!connected) {
        throw new Error('fixture disconnected')
      }
    },
    getDaemonIdentity: () =>
      connected
        ? {
            launchNonce: instance,
            pid: daemonPid,
            startedAtMs,
            providerRelay: true,
            providerRelayKeep: true,
            protocolVersion: 99,
            appVersion: '1.0.0'
          }
        : null,
    onEvent: (listener: (event: unknown) => void) => {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onConnectionClosed: (listener: (explicit: boolean) => void) => {
      disconnectListeners.add(listener)
      return () => disconnectListeners.delete(listener)
    },
    request: async (type: string, payload?: Record<string, unknown>) => {
      if (type === 'probeProviderCwd') {
        return { outcome: 'ok' }
      }
      if (type === 'relaySpawn') {
        const spec = payload?.spec as { env?: Record<string, string> } | undefined
        spawnCalls.push({
          chatKey: String(payload?.chatKey ?? ''),
          agent: String(payload?.agent ?? ''),
          env: spec?.env ?? {}
        })
        await options.onBeforeSpawnReply?.()
        if (options.spawnMode === 'timeout') {
          throw new DaemonRequestTimeoutError('relaySpawn')
        }
        if (options.spawnMode === 'refused') {
          return { refused: 'unavailable' }
        }
        const relayId = `r-${nextRelay++}`
        return {
          relayId,
          pid: 8000 + nextRelay,
          daemonInstance: instance,
          releaseUsersRecorded: true
        }
      }
      if (type === 'relayAttach') {
        if (options.firstAttachTreeUnproven) {
          throw new Error('first attach lost')
        }
        const relayId = String(payload?.relayId ?? '')
        return {
          relayId,
          pid: 8001,
          ackedSeq: 0,
          nextSeq: 1,
          pending: [],
          replayThroughSeq: 0,
          exit: null,
          maxClientRequestId: 0
        }
      }
      if (type === 'relayClose') {
        const relayId = String(payload?.relayId ?? '')
        closeCalls.push(relayId)
        const closed = options.closeProvesExit !== false && !options.firstAttachTreeUnproven
        if (closed && !options.omitExitEvent) {
          queueMicrotask(() => {
            emitEvent('relayExit', relayId, { code: 0, signal: null })
          })
        }
        return { closed }
      }
      if (type === 'relayList') {
        if (options.firstAttachTreeUnproven) {
          return {
            daemonInstance: instance,
            relays: [
              {
                relayId: 'r-1',
                chatKey: spawnCalls[0]?.chatKey,
                exit: { code: 0, signal: null },
                treeCloseUnproven: true
              }
            ]
          }
        }
        return { relays: [], daemonInstance: instance }
      }
      if (type === 'relayWrite' || type === 'relayAck' || type === 'relayDetach') {
        return { ok: true }
      }
      return {}
    }
  }

  return {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub for DaemonClient.
    client: rawClient as unknown as DaemonClient,
    emitExit: (relayId: string, code: number | null = 0) => {
      emitEvent('relayExit', relayId, { code, signal: null })
    },
    disconnect: () => {
      connected = false
      for (const listener of disconnectListeners) {
        listener(false)
      }
    },
    closeCalls,
    spawnCalls
  }
}

describe('AcpSharedServerPool daemon ownership transfer', () => {
  it('spawns under the daemon with a bound kept-temp owner file, records per-chat placement, and removes temp on proven exit', async () => {
    const dataDir = await makeTempDir('orca-shared-relay-ok-')
    const daemon = createFakeRelayDaemon({ omitExitEvent: true })
    installProviderRelayRoute({
      current: async () => daemon.client,
      all: async () => [daemon.client],
      appVersion: '1.0.0',
      idleStopMs: () => 30 * 60_000
    })

    const pool = new AcpSharedServerPool({ relayOwnership: true })
    const gate = new AcpLaunchGate('Antigravity')
    const spawnedServers: unknown[] = []

    const lease1 = await pool.open({
      sessionId: 'chat-1',
      launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir, env: {} },
      options: { onClose: () => {}, onExit: () => {} },
      privateTempDirectory: true,
      agent: 'antigravity',
      accountKey: 'acct-1',
      dataDirectory: dataDir,
      launchGate: gate,
      onServerSpawned: (s) => spawnedServers.push(s)
    })
    const lease2 = await pool.open({
      sessionId: 'chat-2',
      launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir, env: {} },
      options: { onClose: () => {}, onExit: () => {} },
      privateTempDirectory: true,
      agent: 'antigravity',
      accountKey: 'acct-1',
      dataDirectory: dataDir,
      launchGate: gate,
      onServerSpawned: (s) => spawnedServers.push(s)
    })

    // Both chats share one daemon-owned server process.
    expect(daemon.spawnCalls).toHaveLength(1)
    expect(daemon.spawnCalls[0]!.agent).toBe(acpSharedRelayAgent('antigravity'))
    expect(spawnedServers).toHaveLength(1)

    // Kept temp folder lives under acp-kept-temp with durable owner metadata bound to daemon start.
    const tmpDir = daemon.spawnCalls[0]!.env.TMPDIR
    expect(tmpDir).toBeTruthy()
    tempDirs.push(dirname(tmpDir))
    const owner = parseAcpKeptTempOwner(
      await readFile(join(tmpDir, ACP_KEPT_TEMP_OWNER_FILE), 'utf8')
    )
    expect(owner).toMatchObject({
      version: 1,
      agent: 'antigravity',
      daemon: { instance: 'daemon-inst-1', pid: process.pid, startedAtMs: 123_456 },
      relayId: 'r-1',
      accountKey: 'acct-1'
    })

    // Each chat lease records its own relayed run placement with distinct workload leaseId.
    const p1 = takeProviderRelayRunPlacement('chat-1')
    const p2 = takeProviderRelayRunPlacement('chat-2')
    expect(p1).toMatchObject({
      kind: 'relayed',
      relayId: 'r-1',
      daemon: { instance: 'daemon-inst-1', pid: process.pid, startedAtMs: 123_456 },
      workload: lease1.leaseId
    })
    expect(p2).toMatchObject({
      kind: 'relayed',
      relayId: 'r-1',
      daemon: { instance: 'daemon-inst-1', pid: process.pid, startedAtMs: 123_456 },
      workload: lease2.leaseId
    })
    expect(lease1.leaseId).not.toBe(lease2.leaseId)

    // Closing the pool proves daemon exit and removes the kept temp folder.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = pool.closeAll()
      await vi.advanceTimersByTimeAsync(15_001)
      await expect(closing).resolves.toBe(true)
    } finally {
      vi.useRealTimers()
    }
    expect(daemon.closeCalls).toEqual(['r-1'])
    await vi.waitFor(async () => expect(await exists(tmpDir)).toBe(false))
  })

  it('preserves the kept temp folder on lost spawn reply and refuses a second writer', async () => {
    const dataDir = await makeTempDir('orca-shared-relay-lost-reply-')
    const daemon = createFakeRelayDaemon({ spawnMode: 'timeout' })
    installProviderRelayRoute({
      current: async () => daemon.client,
      all: async () => [daemon.client],
      appVersion: '1.0.0',
      idleStopMs: () => 30 * 60_000
    })

    const pool = new AcpSharedServerPool({ relayOwnership: true })
    const open = () =>
      pool.open({
        sessionId: 'chat-1',
        launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir, env: {} },
        options: { onClose: () => {}, onExit: () => {} },
        privateTempDirectory: true,
        agent: 'antigravity',
        dataDirectory: dataDir
      })
    await expect(open()).rejects.toBeInstanceOf(KeptProviderRelayUnreachableError)

    // Kept temp folder and its owner file MUST remain on disk (daemon may still have spawned it).
    const tmpDir = daemon.spawnCalls[0]!.env.TMPDIR
    tempDirs.push(dirname(tmpDir))
    const owner = parseAcpKeptTempOwner(
      await readFile(join(tmpDir, ACP_KEPT_TEMP_OWNER_FILE), 'utf8')
    )
    expect(owner?.daemon.instance).toBe('daemon-inst-1')
    expect(owner?.relayId).toBeUndefined()
    await expect(open()).rejects.toBeInstanceOf(KeptProviderRelayUnreachableError)
    expect(daemon.spawnCalls).toHaveLength(1)
    await pool.closeAll()
  })

  it('closes a launch canceled mid-spawn and preserves kept temp when exit is unproven', async () => {
    const dataDir = await makeTempDir('orca-shared-relay-cancel-')
    const controller = new AbortController()
    let releaseSpawnReply = (): void => {}
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawnReply = resolve
    })
    let spawnEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      spawnEntered = resolve
    })
    const daemon = createFakeRelayDaemon({
      closeProvesExit: true,
      onBeforeSpawnReply: async () => {
        spawnEntered()
        await spawnGate
      }
    })
    installProviderRelayRoute({
      current: async () => daemon.client,
      all: async () => [daemon.client],
      appVersion: '1.0.0',
      idleStopMs: () => 30 * 60_000
    })

    const pool = new AcpSharedServerPool({ relayOwnership: true })
    const opening = pool.open({
      sessionId: 'chat-1',
      launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir, env: {} },
      options: { onClose: () => {}, onExit: () => {} },
      privateTempDirectory: true,
      agent: 'antigravity',
      dataDirectory: dataDir,
      signal: controller.signal
    })
    await entered
    controller.abort()
    await expect(opening).rejects.toThrow(/aborted/i)

    // Now the daemon's spawn reply arrives for the already-aborted opener -> pool must close it.
    releaseSpawnReply()
    await pool.closeAll()
    expect(daemon.closeCalls).toEqual(['r-1'])
  })

  it('preserves the kept temp folder when the daemon disconnects without proving exit (outcomeLost)', async () => {
    const dataDir = await makeTempDir('orca-shared-relay-lost-exit-')
    const daemon = createFakeRelayDaemon()
    installProviderRelayRoute({
      current: async () => daemon.client,
      all: async () => [daemon.client],
      appVersion: '1.0.0',
      idleStopMs: () => 30 * 60_000
    })

    const pool = new AcpSharedServerPool({ relayOwnership: true })
    const onClose = vi.fn()
    await pool.open({
      sessionId: 'chat-1',
      launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir, env: {} },
      options: { onClose, onExit: () => {} },
      privateTempDirectory: true,
      agent: 'antigravity',
      dataDirectory: dataDir
    })

    const tmpDir = daemon.spawnCalls[0]!.env.TMPDIR
    tempDirs.push(dirname(tmpDir))
    daemon.disconnect()
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3_000 })

    // Because daemon disconnected without proving exit (outcomeLost), kept temp MUST NOT be deleted.
    expect(await exists(tmpDir)).toBe(true)
    await expect(pool.closeAll()).resolves.toBe(false)
  })

  it('refuses attaching a chat that carries a daemon tool-front pin', async () => {
    const dataDir = await makeTempDir('orca-shared-relay-front-pin-')
    const daemon = createFakeRelayDaemon()
    installProviderRelayRoute({
      current: async () => daemon.client,
      all: async () => [daemon.client],
      appVersion: '1.0.0',
      idleStopMs: () => 30 * 60_000
    })

    pinProviderRelayFront({ chatKey: 'chat-front-pinned' }, 'daemon-inst-1')
    const pool = new AcpSharedServerPool({ relayOwnership: true })
    await expect(
      pool.open({
        sessionId: 'chat-front-pinned',
        launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir, env: {} },
        options: { onClose: () => {}, onExit: () => {} },
        privateTempDirectory: true,
        agent: 'antigravity',
        dataDirectory: dataDir
      })
    ).rejects.toBeInstanceOf(ProviderRelayFrontMovedError)

    await pool.closeAll()
  })

  it('preserves the attempt when first attach fails and the daemon cannot prove the tree exited', async () => {
    const dataDir = await makeTempDir('orca-shared-relay-unproven-tree-')
    const daemon = createFakeRelayDaemon({ firstAttachTreeUnproven: true })
    installProviderRelayRoute({
      current: async () => daemon.client,
      all: async () => [daemon.client],
      appVersion: '1.0.0',
      idleStopMs: () => 30 * 60_000
    })
    const pool = new AcpSharedServerPool({ relayOwnership: true })
    await expect(
      pool.open({
        sessionId: 'chat-1',
        launch: { command: '/usr/bin/agy', args: ['acp'], cwd: dataDir },
        options: { onClose: () => {}, onExit: () => {} },
        privateTempDirectory: true,
        agent: 'antigravity',
        dataDirectory: dataDir
      })
    ).rejects.toBeInstanceOf(KeptProviderRelayUnreachableError)
    const tmpDir = daemon.spawnCalls[0]!.env.TMPDIR
    tempDirs.push(dirname(tmpDir))
    expect(await exists(join(tmpDir, ACP_KEPT_TEMP_OWNER_FILE))).toBe(true)
    await pool.closeAll()
  })
})
