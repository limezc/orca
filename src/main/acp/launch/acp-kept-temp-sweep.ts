import { opendir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTimeout } from '../../../shared/concurrency/promise-timeout-fallback'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import type { DaemonClient } from '../../daemon/transport/client/daemon-client'
import type { ProviderRelayInfo } from '../../daemon/protocol/daemon-provider-relay-protocol'
import type { StructuredAgentSessionLogger } from '../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { provenGone } from '../../provider-relay/provider-relay-exit-probes'
import {
  keptProviderRelayOutstanding,
  listProviderRelayInstance
} from '../../provider-relay/provider-relay-launch-inventory'
import { providerRelayRoute } from '../../provider-relay/provider-relay-route'
import {
  ACP_KEPT_TEMP_OWNER_FILE,
  acpKeptTempFolderActive,
  acpSharedRelayChatKeyForAttempt,
  parseAcpKeptTempOwner,
  removeKeptAcpFolder,
  type AcpKeptTempOwner
} from './acp-kept-temp-folders'

const SWEEP_BATCH_LIMIT = 64
const PROBE_WAIT_MS = 3_000

type Evidence = {
  listClients?: () => Promise<DaemonClient[]>
  listInstance?: (
    client: DaemonClient,
    instance: string,
    after: number
  ) => Promise<ReadonlyMap<string, ProviderRelayInfo> | null>
  isProcessGone?: (pid: number, birth: number | null) => Promise<boolean>
}

function matches(client: DaemonClient, daemon: AcpKeptTempOwner['daemon']): boolean {
  const identity = client.getDaemonIdentity()
  return (
    identity?.launchNonce === daemon.instance &&
    identity.pid === daemon.pid &&
    identity.startedAtMs === daemon.startedAtMs
  )
}

export function createKeptAcpExitProof(deps: Evidence = {}) {
  const after = performance.timeOrigin + performance.now()
  const list =
    deps.listInstance ??
    ((client, instance, since) => listProviderRelayInstance(client, instance, false, true, since))
  const gone =
    deps.isProcessGone ??
    ((pid, birth) =>
      provenGone(
        {
          hostId: LOCAL_EXECUTION_HOST_ID,
          pid,
          processStartTimeMs: birth,
          spawnToken: ''
        },
        false
      ))
  let clients: Promise<DaemonClient[]> | undefined
  const listings = new Map<string, ReturnType<typeof list>>()
  const daemonExits = new Map<string, Promise<boolean>>()

  return async (owner: AcpKeptTempOwner): Promise<boolean> => {
    if ((owner.observedAtMs ?? owner.createdAtMs) > after) {
      return false
    }
    const { daemon, agentProcess } = owner
    clients ??= withTimeout(
      deps.listClients?.() ?? providerRelayRoute()?.all() ?? Promise.resolve([]),
      PROBE_WAIT_MS,
      []
    )
    const client = (await clients).find((candidate) => matches(candidate, daemon))
    if (client) {
      if (!listings.has(daemon.instance)) {
        listings.set(
          daemon.instance,
          withTimeout(list(client, daemon.instance, after), PROBE_WAIT_MS, null)
        )
      }
      const inventory = await listings.get(daemon.instance)
      if (inventory && matches(client, daemon)) {
        if (owner.relayId !== undefined) {
          const relay = inventory.get(owner.relayId)
          return !relay || !keptProviderRelayOutstanding(relay)
        }
        const chatKey = acpSharedRelayChatKeyForAttempt(owner.agent, owner.attemptId)
        for (const relay of inventory.values()) {
          if (relay.chatKey === chatKey) {
            return !keptProviderRelayOutstanding(relay)
          }
        }
        return false
      }
    }
    if (!agentProcess) {
      return false
    }
    if (!daemonExits.has(daemon.instance)) {
      daemonExits.set(
        daemon.instance,
        withTimeout(gone(daemon.pid, Math.round(daemon.startedAtMs)), PROBE_WAIT_MS, false)
      )
    }
    return (
      (await daemonExits.get(daemon.instance)) === true &&
      (await withTimeout(gone(agentProcess.pid, agentProcess.startedAtMs), PROBE_WAIT_MS, false))
    )
  }
}

export async function sweepAcpKeptTempRoot(
  root: string,
  deps: Evidence & { logger?: StructuredAgentSessionLogger; batchLimit?: number } = {}
): Promise<{ scanned: number; removed: number; preserved: number }> {
  const directory = await opendir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  })
  const candidates: string[] = []
  let overflow = 0
  if (directory) {
    for await (const entry of directory) {
      if (candidates.length === (deps.batchLimit ?? SWEEP_BATCH_LIMIT)) {
        overflow = 1
        break
      }
      if (entry.isDirectory() && entry.name.startsWith('run-')) {
        candidates.push(join(root, entry.name))
      }
    }
  }
  const proven = createKeptAcpExitProof(deps)
  let removed = 0
  for (let i = 0; i < candidates.length; i += 8) {
    await Promise.all(
      candidates.slice(i, i + 8).map(async (path) => {
        if (acpKeptTempFolderActive(path)) {
          return
        }
        const raw = await readFile(join(path, ACP_KEPT_TEMP_OWNER_FILE), 'utf8').catch(() => '')
        const owner = parseAcpKeptTempOwner(raw)
        if (owner && (await proven(owner)) && (await removeKeptAcpFolder(path, deps.logger))) {
          removed += 1
        }
      })
    )
  }
  return { scanned: candidates.length, removed, preserved: candidates.length - removed + overflow }
}
