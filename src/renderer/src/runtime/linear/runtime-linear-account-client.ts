import { callRuntimeRpc, callRuntimeRpcResponse } from '../rpc/calls/runtime-rpc-call'
import { captureRuntimeEnvironmentRequestRevision } from '../rpc/environment-revisions/runtime-environment-revision'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { hostAcceptsIntegrationWrite } from '../../../../shared/settings/host-owned-integrations'
import type { LinearConnectResult } from './runtime-linear-client'

// Linear access on a host named by the caller (the Settings Host menu), never the focused default.

/** The runtime and pairing that said it takes Linear access changes; a write is sent only to them. */
export type LinearHostWritePin = {
  expectedEnvironmentRuntimeId: string
  expectedEnvironmentPairingRevision: number | undefined
}

/** Asks the host, right before a write, whether it takes Linear access changes; null when it does not. */
export async function readLinearHostWritePin(
  environmentId: string
): Promise<LinearHostWritePin | null> {
  const expectedEnvironmentPairingRevision = captureRuntimeEnvironmentRequestRevision(environmentId)
  const reply = await callRuntimeRpcResponse<{ settings: Record<string, unknown> }>(
    { kind: 'environment', environmentId },
    'settings.get',
    undefined,
    { timeoutMs: 15_000, expectedEnvironmentPairingRevision }
  )
  return hostAcceptsIntegrationWrite(reply.result.settings, 'linear')
    ? { expectedEnvironmentRuntimeId: reply._meta.runtimeId, expectedEnvironmentPairingRevision }
    : null
}

/** A paired browser's own host is its server; whether that server takes Linear access changes. */
export async function readBrowserHostLinearWrites(): Promise<boolean> {
  const reply = await callRuntimeRpc<{ settings: Record<string, unknown> }>(
    { kind: 'local' },
    'settings.get',
    undefined,
    { timeoutMs: 15_000 }
  )
  return hostAcceptsIntegrationWrite(reply.settings, 'linear')
}

export async function linearConnectForTarget(
  target: RuntimeClientTarget,
  apiKey: string,
  pin?: LinearHostWritePin
): Promise<LinearConnectResult> {
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearConnectResult>(
        target,
        'linear.connect',
        { apiKey },
        { timeoutMs: 30_000, ...pin }
      )
    : window.api.linear.connect({ apiKey })
}

export async function linearTestConnectionForTarget(
  target: RuntimeClientTarget,
  workspaceId: string
): Promise<LinearConnectResult> {
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearConnectResult>(
        target,
        'linear.testConnection',
        { workspaceId },
        { timeoutMs: 30_000 }
      )
    : window.api.linear.testConnection({ workspaceId })
}

export async function linearDisconnectForTarget(
  target: RuntimeClientTarget,
  workspaceId: string,
  pin?: LinearHostWritePin
): Promise<void> {
  if (target.kind === 'environment') {
    await callRuntimeRpc<{ ok: true }>(
      target,
      'linear.disconnect',
      { workspaceId },
      { timeoutMs: 15_000, ...pin }
    )
    return
  }
  await window.api.linear.disconnect({ workspaceId })
}
