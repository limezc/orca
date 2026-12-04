import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { LinearConnectResult } from './runtime-linear-client'

// Linear access on a host named by the caller (the Settings Host menu), never the focused default.

export async function linearConnectForTarget(
  target: RuntimeClientTarget,
  apiKey: string
): Promise<LinearConnectResult> {
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearConnectResult>(
        target,
        'linear.connect',
        { apiKey },
        { timeoutMs: 30_000 }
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
  workspaceId: string
): Promise<void> {
  if (target.kind === 'environment') {
    await callRuntimeRpc<{ ok: true }>(
      target,
      'linear.disconnect',
      { workspaceId },
      { timeoutMs: 15_000 }
    )
    return
  }
  await window.api.linear.disconnect({ workspaceId })
}
