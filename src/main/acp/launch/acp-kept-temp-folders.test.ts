import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DaemonClient } from '../../daemon/transport/client/daemon-client'
import type { ProviderRelayInfo } from '../../daemon/protocol/daemon-provider-relay-protocol'
import { isAgentSessionPreSpawnError } from '../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-errors'
import {
  ACP_KEPT_TEMP_OWNER_FILE,
  acpKeptTempRoot,
  acpSharedRelayChatKeyForAttempt,
  allocateAcpKeptTempFolder,
  parseAcpKeptTempOwner,
  type AcpKeptTempOwner
} from './acp-kept-temp-folders'
import { sweepAcpKeptTempRoot } from './acp-kept-temp-sweep'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await chmod(dir, 0o700).catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    })
  )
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

function fakeDaemonClient(instance: string, pid = 1001, startedAtMs = 10_000): DaemonClient {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: sweep reads only getDaemonIdentity().
  return {
    getDaemonIdentity: () => ({ launchNonce: instance, pid, startedAtMs, providerRelay: true })
  } as unknown as DaemonClient
}

function relayInfo(overrides: Partial<ProviderRelayInfo> = {}): ProviderRelayInfo {
  return {
    relayId: 'r-1',
    chatKey: 'acp-shared:antigravity:attempt-1',
    agent: 'acp-shared:antigravity',
    pid: 2002,
    attached: false,
    nextSeq: 1,
    ackedSeq: 0,
    exit: null,
    ...overrides
  }
}

describe('acp-kept-temp-folders', () => {
  it('uses a downgrade-safe root separate from acp-temp and isolates attempts so old exits cannot delete newer folders', async () => {
    const dataDir = await makeTempDir('orca-kept-temp-root-')
    const keptRoot = await acpKeptTempRoot(dataDir, 'antigravity')
    tempDirs.push(keptRoot)
    expect(keptRoot).not.toContain('acp-temp')

    const daemon = { instance: 'd-1', pid: 1001, startedAtMs: 10_000 }
    const first = await allocateAcpKeptTempFolder({
      dataDirectory: dataDir,
      agent: 'antigravity',
      daemon,
      accountKey: 'acct-a'
    })
    const second = await allocateAcpKeptTempFolder({
      dataDirectory: dataDir,
      agent: 'antigravity',
      daemon,
      accountKey: 'acct-a'
    })
    expect(first.path).not.toBe(second.path)

    const ownerRaw = await readFile(join(first.path, ACP_KEPT_TEMP_OWNER_FILE), 'utf8')
    const owner = parseAcpKeptTempOwner(ownerRaw)
    expect(owner).toMatchObject({
      version: 1,
      attemptId: first.attemptId,
      agent: 'antigravity',
      daemon,
      accountKey: 'acct-a'
    })

    // First attempt exits cleanly -> removes only its own folder; second remains intact.
    await first.removeIfProvenExited(true)
    expect(await exists(first.path)).toBe(false)
    expect(await exists(second.path)).toBe(true)

    // Unproven exit (e.g. lost daemon outcome) preserves the folder on disk.
    await second.removeIfProvenExited(false)
    expect(await exists(second.path)).toBe(true)
  })

  it('fails pre-spawn and cleans up the empty folder if owner metadata cannot be written', async () => {
    const dataDir = await makeTempDir('orca-kept-temp-ro-')
    const keptRoot = await acpKeptTempRoot(dataDir, 'antigravity')
    await mkdir(keptRoot, { recursive: true, mode: 0o700 })
    await chmod(keptRoot, 0o500)
    tempDirs.push(keptRoot)

    let caught: unknown
    try {
      await allocateAcpKeptTempFolder({
        dataDirectory: dataDir,
        agent: 'antigravity',
        daemon: { instance: 'd-1', pid: 1001, startedAtMs: 10_000 },
        attemptId: 'ro-attempt'
      })
    } catch (error) {
      caught = error
    } finally {
      await chmod(keptRoot, 0o700).catch(() => undefined)
    }

    expect(isAgentSessionPreSpawnError(caught)).toBe(true)
    expect(await readdir(keptRoot)).toEqual([])
  })

  it('preserves unowned, corrupt, and unknown-owner folders while reclaiming only positively proven dead folders', async () => {
    const root = await makeTempDir('orca-kept-temp-sweep-')
    const now = 500_000

    // 1. Folder with no owner file (Finding #4) -> MUST be preserved.
    const noOwner = join(root, 'run-0123456789abcdef')
    await mkdir(noOwner, { recursive: true })

    // 2. Folder with corrupt JSON owner -> MUST be preserved.
    const corrupt = join(root, 'run-corrupt')
    await mkdir(corrupt, { recursive: true })
    await writeFile(join(corrupt, ACP_KEPT_TEMP_OWNER_FILE), '{not-json')

    // 3. Live relay on answering daemon -> MUST be preserved.
    const liveDir = join(root, 'run-live')
    await mkdir(liveDir, { recursive: true })
    const liveOwner: AcpKeptTempOwner = {
      version: 1,
      attemptId: 'live',
      agent: 'antigravity',
      createdAtMs: now - 10_000,
      daemon: { instance: 'd-live', pid: 1001, startedAtMs: 1_000 },
      relayId: 'r-live'
    }
    await writeFile(join(liveDir, ACP_KEPT_TEMP_OWNER_FILE), JSON.stringify(liveOwner))

    // 4. Gone relay on answering daemon -> MUST be removed.
    const goneDir = join(root, 'run-gone')
    await mkdir(goneDir, { recursive: true })
    const goneOwner: AcpKeptTempOwner = {
      version: 1,
      attemptId: 'gone',
      agent: 'antigravity',
      createdAtMs: now - 10_000,
      daemon: { instance: 'd-live', pid: 1001, startedAtMs: 1_000 },
      relayId: 'r-gone'
    }
    await writeFile(join(goneDir, ACP_KEPT_TEMP_OWNER_FILE), JSON.stringify(goneOwner))

    // 5. Unreachable daemon whose listing times out -> MUST be preserved.
    const timeoutDir = join(root, 'run-timeout')
    await mkdir(timeoutDir, { recursive: true })
    const timeoutOwner: AcpKeptTempOwner = {
      version: 1,
      attemptId: 'timeout',
      agent: 'antigravity',
      createdAtMs: now - 300_000,
      daemon: { instance: 'd-timeout', pid: 1002, startedAtMs: 2_000 },
      relayId: 'r-timeout'
    }
    await writeFile(join(timeoutDir, ACP_KEPT_TEMP_OWNER_FILE), JSON.stringify(timeoutOwner))

    // 6. Dead daemon + proven-dead agent process -> MUST be removed.
    const deadBothDir = join(root, 'run-dead-both')
    await mkdir(deadBothDir, { recursive: true })
    const deadBothOwner: AcpKeptTempOwner = {
      version: 1,
      attemptId: 'dead-both',
      agent: 'antigravity',
      createdAtMs: now - 10_000,
      daemon: { instance: 'd-dead', pid: 1003, startedAtMs: 3_000 },
      relayId: 'r-dead-both',
      agentProcess: { pid: 2003, startedAtMs: 3_500 }
    }
    await writeFile(join(deadBothDir, ACP_KEPT_TEMP_OWNER_FILE), JSON.stringify(deadBothOwner))

    // 7. Dead daemon + still-live agent process -> MUST be preserved.
    const deadDaemonLiveAgentDir = join(root, 'run-live-agent')
    await mkdir(deadDaemonLiveAgentDir, { recursive: true })
    const deadDaemonLiveAgentOwner: AcpKeptTempOwner = {
      version: 1,
      attemptId: 'live-agent',
      agent: 'antigravity',
      createdAtMs: now - 300_000,
      daemon: { instance: 'd-dead', pid: 1003, startedAtMs: 3_000 },
      relayId: 'r-live-agent',
      agentProcess: { pid: 2004, startedAtMs: 3_600 }
    }
    await writeFile(
      join(deadDaemonLiveAgentDir, ACP_KEPT_TEMP_OWNER_FILE),
      JSON.stringify(deadDaemonLiveAgentOwner)
    )

    // Neither a pending reservation nor a lost reply is disproved by its age.
    const freshReserveDir = join(root, 'run-reserve-fresh')
    await mkdir(freshReserveDir, { recursive: true })
    await writeFile(
      join(freshReserveDir, ACP_KEPT_TEMP_OWNER_FILE),
      JSON.stringify({
        version: 1,
        attemptId: 'reserve-fresh',
        agent: 'antigravity',
        createdAtMs: now - 5_000,
        daemon: { instance: 'd-live', pid: 1001, startedAtMs: 1_000 }
      } satisfies AcpKeptTempOwner)
    )

    const staleReserveDir = join(root, 'run-reserve-stale')
    await mkdir(staleReserveDir, { recursive: true })
    await writeFile(
      join(staleReserveDir, ACP_KEPT_TEMP_OWNER_FILE),
      JSON.stringify({
        version: 1,
        attemptId: 'reserve-stale',
        agent: 'antigravity',
        createdAtMs: now - 180_000,
        daemon: { instance: 'd-live', pid: 1001, startedAtMs: 1_000 }
      } satisfies AcpKeptTempOwner)
    )

    const result = await sweepAcpKeptTempRoot(root, {
      listClients: async () => [
        fakeDaemonClient('d-live', 1001, 1_000),
        fakeDaemonClient('d-timeout', 1002, 2_000)
      ],
      listInstance: async (_client, instance) => {
        if (instance === 'd-live') {
          return new Map([
            [
              'r-live',
              relayInfo({
                relayId: 'r-live',
                chatKey: acpSharedRelayChatKeyForAttempt('antigravity', 'live')
              })
            ]
          ])
        }
        return null
      },
      isProcessGone: async (pid) => pid === 1003 || pid === 2003
    })

    expect(result).toEqual({ scanned: 9, removed: 2, preserved: 7 })
    expect(await exists(noOwner)).toBe(true)
    expect(await exists(corrupt)).toBe(true)
    expect(await exists(liveDir)).toBe(true)
    expect(await exists(goneDir)).toBe(false)
    expect(await exists(timeoutDir)).toBe(true)
    expect(await exists(deadBothDir)).toBe(false)
    expect(await exists(deadDaemonLiveAgentDir)).toBe(true)
    expect(await exists(freshReserveDir)).toBe(true)
    expect(await exists(staleReserveDir)).toBe(true)
  })

  it('bounds daemon listing RPCs to O(D) across 100 and 1,000 leftover folders', async () => {
    for (const totalFolders of [100, 1_000]) {
      const root = await makeTempDir(`orca-kept-temp-scale-${totalFolders}-`)
      const daemonInstances = ['d-a', 'd-b', 'd-c']
      await Promise.all(
        Array.from({ length: totalFolders }, async (_, index) => {
          const folder = join(root, `run-scale-${index}`)
          await mkdir(folder, { recursive: true })
          const owner: AcpKeptTempOwner = {
            version: 1,
            attemptId: `scale-${index}`,
            agent: 'antigravity',
            createdAtMs: 1_000,
            daemon: {
              instance: daemonInstances[index % daemonInstances.length]!,
              pid: 5000 + (index % daemonInstances.length),
              startedAtMs: 1_000
            },
            relayId: `r-${index}`
          }
          await writeFile(join(folder, ACP_KEPT_TEMP_OWNER_FILE), JSON.stringify(owner))
        })
      )

      const listInstance = vi.fn(async () => new Map<string, ProviderRelayInfo>())
      const result = await sweepAcpKeptTempRoot(root, {
        batchLimit: totalFolders,
        listClients: async () =>
          daemonInstances.map((instance, i) => fakeDaemonClient(instance, 5000 + i, 1_000)),
        listInstance
      })

      expect(result.scanned).toBe(totalFolders)
      expect(result.removed).toBe(totalFolders)
      // Strictly O(D): at most 1 listing RPC per daemon instance, regardless of 100 vs 1,000 folders.
      expect(listInstance).toHaveBeenCalledTimes(daemonInstances.length)
    }
  })
})
