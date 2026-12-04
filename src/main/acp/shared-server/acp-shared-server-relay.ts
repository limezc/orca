import { randomUUID } from 'node:crypto'
import type { AgentSessionRunPlacementLaunch } from '../../../shared/agent-session/lifecycle/agent-session-run-placement'
import type { StructuredAgentSessionLogger } from '../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type {
  ManagedProviderProcess,
  ProviderProcessExit
} from '../../provider-process/managed-provider-process'
import type { ProviderProcessCloseResult } from '../../provider-process/provider-process-close'
import type { ProviderProcessLaunch } from '../../provider-process/provider-process-launch'
import {
  launchRelayedProviderProcess,
  takeProviderRelayRunPlacement
} from '../../provider-relay/app-provider-relays'
import { KeptProviderRelayUnreachableError } from '../../provider-relay/provider-relay-kept-rebind'
import { readProcessStartTimeMs } from '../../runtime/agent-session/ownership/agent-session-process-identity-probe'
import type { AcpLaunchGate } from '../launch/acp-launch-gate'
import {
  acpKeptTempRoot,
  acpSharedRelayChatKeyForAttempt,
  allocateAcpKeptTempFolder,
  type AcpKeptTempFolder
} from '../launch/acp-kept-temp-folders'
import { createKeptAcpExitProof, sweepAcpKeptTempRoot } from '../launch/acp-kept-temp-sweep'
import { acpRelayWorkMarkers } from '../process/acp-relay-work-markers'
import type { AcpSharedServerProcess } from './acp-shared-server-types'

type AcpSharedServerRelayPlacement = Extract<AgentSessionRunPlacementLaunch, { kind: 'relayed' }>

type AcpSharedServerRelayedLaunchResult =
  | { kind: 'fallback' }
  | { kind: 'canceled' }
  | {
      kind: 'relayed'
      managed: AcpSharedServerProcess
      placement: AcpSharedServerRelayPlacement
      cleanupTemp: () => Promise<void>
    }

class PreSpawnCanceledError extends Error {}

export const acpSharedRelayAgent = (agent: string): string => `acp-shared:${agent}`

export async function launchRelayedSharedServerProcess(input: {
  launch: ProviderProcessLaunch
  poolKey: string
  dataDirectory: string
  agent: string
  accountKey?: string
  launchGate?: AcpLaunchGate
  logger?: StructuredAgentSessionLogger
  isCanceled: () => boolean
}): Promise<AcpSharedServerRelayedLaunchResult> {
  const root = await acpKeptTempRoot(input.dataDirectory, input.agent, input.poolKey)
  const attemptId = randomUUID()
  const chatKey = acpSharedRelayChatKeyForAttempt(input.agent, attemptId)
  const swept = await sweepAcpKeptTempRoot(root, { logger: input.logger })
  if (swept.preserved > 0) {
    throw new KeptProviderRelayUnreachableError(chatKey)
  }
  const prepared: { folder?: AcpKeptTempFolder } = {}
  const preserveUnanswered = async (folder: AcpKeptTempFolder | undefined): Promise<void> => {
    if (!folder) {
      return
    }
    await folder.removeIfProvenExited(false)
    const settled = Promise.withResolvers<void>()
    input.launchGate?.retain({
      onExit: (listener) => void settled.promise.then(listener),
      close: async () => {
        if (!(await createKeptAcpExitProof()(folder.currentOwner()).catch(() => false))) {
          return false
        }
        settled.resolve()
        return true
      }
    })
  }
  let serverStartTimeMs: number | null = null
  let relayed
  try {
    relayed = await launchRelayedProviderProcess(input.launch, {
      chatKey,
      markers: { ...acpRelayWorkMarkers(input.agent), agent: acpSharedRelayAgent(input.agent) },
      only: 'spawn',
      servesManyFolders: true,
      durable: async () => true,
      beforeSpawn: async (spec, daemon) => {
        if (input.isCanceled()) {
          throw new PreSpawnCanceledError()
        }
        const folder = await allocateAcpKeptTempFolder({
          ...input,
          attemptId,
          daemon: {
            instance: daemon.launchNonce,
            pid: daemon.pid,
            startedAtMs: daemon.startedAtMs
          }
        })
        prepared.folder = folder
        if (input.isCanceled()) {
          throw new PreSpawnCanceledError()
        }
        return {
          ...spec,
          env: { ...spec.env, TMPDIR: folder.path, TEMP: folder.path, TMP: folder.path }
        }
      },
      recordSpawn: async (relayId, pid) => {
        const observedAtMs = performance.timeOrigin + performance.now()
        serverStartTimeMs = await readProcessStartTimeMs(pid).catch(() => null)
        await prepared.folder
          ?.updateOwner({
            relayId,
            observedAtMs,
            agentProcess: { pid, startedAtMs: serverStartTimeMs }
          })
          .catch((error: unknown) =>
            input.logger?.warn('ACP kept temp owner update failed after spawn', {
              scope: 'acp-kept-temp',
              path: prepared.folder?.path,
              error
            })
          )
      }
    })
  } catch (error) {
    if (error instanceof PreSpawnCanceledError) {
      await prepared.folder?.removeUnused()
      return { kind: 'canceled' }
    }
    await preserveUnanswered(prepared.folder)
    throw error
  }
  const { folder } = prepared
  if (!relayed) {
    await folder?.removeUnused()
    return { kind: 'fallback' }
  }
  const placement = takeProviderRelayRunPlacement(chatKey)
  if (!folder || placement.kind !== 'relayed') {
    await relayed.managed.close().catch(() => undefined)
    await preserveUnanswered(folder)
    throw new KeptProviderRelayUnreachableError(chatKey)
  }
  relayed.child.releaseOutput()
  return {
    kind: 'relayed',
    managed: withRelayExitProof(relayed.managed, folder, relayed.child.noteOwnerExited),
    placement: {
      ...placement,
      ...(serverStartTimeMs !== null ? { agentStartTimeMs: serverStartTimeMs } : {})
    },
    cleanupTemp: () => folder.removeIfProvenExited(true)
  }
}

function withRelayExitProof(
  managed: ManagedProviderProcess,
  folder: AcpKeptTempFolder,
  noteOwnerExited: () => void
): AcpSharedServerProcess {
  let observed: ProviderProcessExit | null = null
  let closeResult: ProviderProcessCloseResult | null = null
  const listeners = new Set<(exit: ProviderProcessExit) => void>()
  const acceptExit = (): true => {
    if (!observed) {
      const exit = managed.exitStatus ?? {
        code: null,
        signal: null,
        processless: false,
        outcomeLost: true as const
      }
      observed = exit
      noteOwnerExited()
      for (const listener of listeners) {
        listener(exit)
      }
      listeners.clear()
    }
    return true
  }
  const proveExit = () =>
    createKeptAcpExitProof()(folder.currentOwner()).then((proven) => proven && acceptExit())
  managed.onExit(() => void proveExit().catch(() => false))
  return {
    ...managed,
    get rootVerdict() {
      return observed ? 'exited' : 'live'
    },
    get exitStatus() {
      return observed
    },
    get lastCloseResult() {
      return closeResult
    },
    onExit(listener) {
      if (observed) {
        listener(observed)
      } else {
        listeners.add(listener)
      }
    },
    async close() {
      if (!observed) {
        await managed.close().catch(() => null)
      }
      const proven = observed !== null || (await proveExit().catch(() => false))
      closeResult = proven ? { root: 'exited', tree: 'exited' } : { root: 'live', tree: null }
      return closeResult
    }
  }
}
