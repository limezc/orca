import { AcpConnectionClosedError } from '../transport/acp-errors'
import {
  buildPooledSharedServerConfig,
  withSharedServerTempDirectory,
  type AcpSharedServerSpec
} from './acp-shared-server-key'
import { AcpSharedServer } from './acp-shared-server'
import { launchRelayedSharedServerProcess } from './acp-shared-server-relay'
import type { AcpSharedServerConfig, AcpSharedServerOpenInput } from './acp-shared-server-types'

export type AcpSharedServerPoolConfig = Pick<
  AcpSharedServerConfig,
  'handshakeTimeoutMs' | 'sessionCloseTimeoutMs' | 'spawnProcess'
> & {
  idleStopMs?: number
  relayOwnership?: boolean
}

export async function startAcpSharedServer(
  spec: AcpSharedServerSpec,
  input: AcpSharedServerOpenInput,
  config: AcpSharedServerPoolConfig,
  state: { waiters: number; retired: boolean },
  hooks: Pick<AcpSharedServerConfig, 'onFreed' | 'onRetired' | 'onStopping'> & {
    isClosed: () => boolean
    register: (server: AcpSharedServer) => void
  }
): Promise<AcpSharedServer | null> {
  const { dataDirectory, agent, logger } = input
  const { isClosed, register, ...serverHooks } = hooks
  const assertActive = (): boolean => {
    if (isClosed()) {
      throw new AcpConnectionClosedError('ACP shared server pool is closed')
    }
    if (state.waiters <= 0) {
      throw new AcpConnectionClosedError('ACP shared server open aborted')
    }
    return !state.retired
  }
  const relay =
    input.privateTempDirectory && !config.spawnProcess && config.relayOwnership
      ? await launchRelayedSharedServerProcess({
          ...input,
          launch: spec.launch,
          poolKey: spec.key,
          accountKey: spec.accountKey,
          isCanceled: () => isClosed() || state.waiters <= 0 || state.retired
        })
      : null
  if (relay?.kind === 'canceled') {
    assertActive()
    return null
  }
  const relayed = relay?.kind === 'relayed' ? relay : null
  const temp =
    !relayed && input.privateTempDirectory && !config.spawnProcess
      ? await withSharedServerTempDirectory(spec.launch, dataDirectory, agent, logger)
      : undefined
  let server: AcpSharedServer | undefined
  const cleanup = async () => {
    if (server) {
      await server.close().catch(() => false)
      return
    }
    const closed = await relayed?.managed.close().catch(() => null)
    if (!relayed || closed?.root === 'exited') {
      await (relayed?.cleanupTemp ?? temp?.cleanupTemp)?.().catch(() => undefined)
    }
  }
  try {
    if (!relayed && !assertActive()) {
      await cleanup()
      return null
    }
    server = new AcpSharedServer(
      { ...spec, launch: temp?.launch ?? spec.launch },
      buildPooledSharedServerConfig(config, input, relayed?.cleanupTemp ?? temp?.cleanupTemp, {
        ...serverHooks,
        ...(relayed && { managed: relayed.managed, relayPlacement: relayed.placement })
      })
    )
    input.launchGate?.retain(server)
    input.onServerSpawned?.(server)
    if (relayed && !assertActive()) {
      await cleanup()
      return null
    }
    register(server)
    return server
  } catch (error) {
    await cleanup()
    throw error
  }
}
