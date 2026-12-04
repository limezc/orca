import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import {
  linearStatusForTarget,
  type LinearConnectResult
} from '@/runtime/linear/runtime-linear-client'
import {
  linearConnectForTarget,
  linearDisconnectForTarget,
  linearTestConnectionForTarget
} from '@/runtime/linear/runtime-linear-account-client'
import { runtimeHostConnectionStateForEntry } from '@/runtime/hosts/connections/runtime-host-connection-state'
import { getEnvironmentRuntimeContextKey } from '@/runtime/hosts/observations/provider-runtime-context'
import { useRuntimeHostStatusSelector } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { isConnectedRuntimeHostState } from '../../../../../shared/remote-runtime/host-status/runtime-host-connection-state'
import { hostAcceptsIntegrationWrite } from '../../../../../shared/settings/host-owned-integrations'
import type { LinearConnectionStatus } from '../../../../../shared/linear/workspace-types'
import { errorMessage } from '../../../../../shared/errors/error-message'
import { readHostSettings } from '../../settings/host-scope/host-settings-read'
import type { SettingsHostScope } from '../../settings/host-scope/settings-host-scope'
import {
  useServerSettingValue,
  useSettingsHostLabel,
  type HostSettingsReply
} from '../../settings/host-scope/use-host-setting'

const NOT_CONNECTED: LinearConnectionStatus = { connected: false, viewer: null }

function readLinearWrites(settings: HostSettingsReply): boolean {
  return hostAcceptsIntegrationWrite(settings, 'linear')
}

/** Asks the host again whether it still takes Linear access changes from here. */
async function readLinearWriteAccepted(
  environmentId: string
): Promise<'accepted' | 'unsupported' | 'unreachable'> {
  const fresh = readHostSettings(environmentId, true)
  try {
    return readLinearWrites((await fresh.result).settings) ? 'accepted' : 'unsupported'
  } catch {
    return 'unreachable'
  } finally {
    fresh.release()
  }
}

export type HostLinearConnection = {
  hostLabel: string
  remote: boolean
  status: LinearConnectionStatus
  checking: boolean
  /** The host gave no answer; this computer's Linear access never stands in for it. */
  unreachable: boolean
  /** Why Linear access cannot be changed on this host from here, or null when it can. */
  writeBlockedNote: string | null
  recheck: () => void
  connect: (apiKey: string) => Promise<LinearConnectResult>
  test: (workspaceId: string) => Promise<LinearConnectResult>
  disconnect: (workspaceId: string) => Promise<void>
}

/** Linear access on the host the Settings picker names. Mount it keyed by that host, so a host
 *  switch drops the open dialog and any answer still on its way from the host just left. */
export function useHostLinearConnection(hostScope: SettingsHostScope): HostLinearConnection {
  const t = useTranslate()
  const { target, available } = hostScope
  const environmentId = target.kind === 'environment' ? target.environmentId : null
  const hostLabel = useSettingsHostLabel(target)
  const hostConnected = useRuntimeHostStatusSelector(environmentId, (entry) =>
    environmentId ? isConnectedRuntimeHostState(runtimeHostConnectionStateForEntry(entry)) : true
  )
  const writes = useServerSettingValue({
    environmentId: available ? environmentId : null,
    read: readLinearWrites,
    updateFailedMessage: ''
  })
  const [read, setRead] = useState<
    { state: 'loading' } | { state: 'error' } | { state: 'ready'; status: LinearConnectionStatus }
  >({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // A slower answer to an earlier read must not undo what a later read or write showed.
  const generation = useRef(0)

  useEffect(() => {
    if (!available) {
      return
    }
    const loaded = ++generation.current
    let current = true
    void linearStatusForTarget(
      environmentId ? { kind: 'environment', environmentId } : { kind: 'local' }
    ).then(
      (status) => {
        if (current && loaded === generation.current) {
          setRead({ state: 'ready', status })
        }
      },
      () => {
        if (current && loaded === generation.current) {
          setRead({ state: 'error' })
        }
      }
    )
    return () => {
      current = false
    }
    // Regained contact re-reads.
  }, [environmentId, available, attempt, hostConnected])

  const unsupportedNote = t(
    'components.integrations.linear.updateHostToChange',
    'Update Orca on {{host}} to change its Linear access from here.',
    { host: hostLabel }
  )
  const unreachableNote = t(
    'automations.hostUnreachable',
    "Couldn't reach {{host}}. Try again once it's back.",
    { host: hostLabel }
  )
  /** Checked right before each write, so a host that changed since the card loaded is not written blind. */
  const writeRefusal = async (): Promise<string | null> => {
    const accepted = environmentId ? await readLinearWriteAccepted(environmentId) : 'accepted'
    return accepted === 'accepted'
      ? null
      : accepted === 'unsupported'
        ? unsupportedNote
        : unreachableNote
  }
  const afterWrite = (): void => {
    setAttempt((count) => count + 1)
    // Tasks and the pickers show the store's copy of one host's access; refresh it only when it is this host's.
    const store = useAppStore.getState()
    if (store.linearStatusContextKey === getEnvironmentRuntimeContextKey(environmentId)) {
      void store.checkLinearConnection(true)
    }
  }
  const settingsUnreadable = environmentId !== null && writes.setting.state === 'error'
  const unreachable = !available || read.state === 'error' || settingsUnreadable

  return {
    hostLabel,
    remote: environmentId !== null,
    status: read.state === 'ready' ? read.status : NOT_CONNECTED,
    checking:
      !unreachable &&
      (read.state === 'loading' || (environmentId !== null && writes.setting.state === 'loading')),
    unreachable,
    writeBlockedNote:
      environmentId !== null && writes.setting.state === 'ready' && !writes.setting.value
        ? unsupportedNote
        : null,
    recheck: () => {
      setRead({ state: 'loading' })
      writes.retry()
      setAttempt((count) => count + 1)
    },
    connect: async (apiKey) => {
      const refusal = await writeRefusal()
      if (refusal) {
        return { ok: false, error: refusal }
      }
      try {
        const result = await linearConnectForTarget(target, apiKey)
        if (result.ok) {
          afterWrite()
        }
        return result
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    test: async (workspaceId) => {
      try {
        return await linearTestConnectionForTarget(target, workspaceId)
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    disconnect: async (workspaceId) => {
      const refusal = await writeRefusal()
      if (refusal) {
        throw new Error(refusal)
      }
      // A refused or lost disconnect re-reads too, so the row shows what the host still has.
      await linearDisconnectForTarget(target, workspaceId).finally(afterWrite)
    }
  }
}
