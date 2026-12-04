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
  linearTestConnectionForTarget,
  readBrowserHostLinearWrites,
  readLinearHostWritePin,
  type LinearHostWritePin
} from '@/runtime/linear/runtime-linear-account-client'
import { runtimeHostConnectionStateForEntry } from '@/runtime/hosts/connections/runtime-host-connection-state'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { useRuntimeHostStatusSelector } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { isConnectedRuntimeHostState } from '../../../../../shared/remote-runtime/host-status/runtime-host-connection-state'
import { hostAcceptsIntegrationWrite } from '../../../../../shared/settings/host-owned-integrations'
import type { LinearConnectionStatus } from '../../../../../shared/linear/workspace-types'
import { errorMessage } from '../../../../../shared/errors/error-message'
import type { SettingsHostScope } from '../../settings/host-scope/settings-host-scope'
import {
  useServerSettingValue,
  useSettingsHostLabel,
  type HostSettingsReply
} from '../../settings/host-scope/use-host-setting'

const NOT_CONNECTED: LinearConnectionStatus = { connected: false, viewer: null }
const LOCAL_HOST_KEY = 'local'

function readLinearWrites(settings: HostSettingsReply): boolean {
  return hostAcceptsIntegrationWrite(settings, 'linear')
}

// A write may finish after its card was replaced (a host switch and back); whichever card shows
// that host then re-reads.
const accessChangeListeners = new Map<string, Set<() => void>>()

function announceLinearAccessChange(hostKey: string): void {
  accessChangeListeners.get(hostKey)?.forEach((listener) => listener())
  // Tasks and the pickers show the store's copy of the default host's access, which may be this
  // host's or a read of it still on its way; a forced read supersedes that one.
  void useAppStore.getState().checkLinearConnection(true)
}

type WriteAdmission = { pin?: LinearHostWritePin } | 'unsupported' | 'unreachable'

/** `browserHost`: a paired browser's own host is its server, reached without an environment id. */
async function admitLinearWrite(
  environmentId: string | null,
  browserHost: boolean
): Promise<WriteAdmission> {
  try {
    if (!environmentId) {
      return !browserHost || (await readBrowserHostLinearWrites()) ? {} : 'unsupported'
    }
    const pin = await readLinearHostWritePin(environmentId)
    return pin ? { pin } : 'unsupported'
  } catch {
    return 'unreachable'
  }
}

type HostRead =
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ready'; status: LinearConnectionStatus; browserHostWrites: boolean }

export type HostLinearConnection = {
  /** Changes when the picked host does; state made for one host must not outlive it. */
  hostKey: string
  hostLabel: string
  remote: boolean
  status: LinearConnectionStatus
  checking: boolean
  /** Set when the host gave no answer; this computer's Linear access never stands in for it. */
  unreachableNote: string | null
  /** Why Linear access cannot be changed or tested on this host from here, or null when it can. */
  writeBlockedNote: string | null
  recheck: () => void
  connect: (apiKey: string) => Promise<LinearConnectResult>
  test: (workspaceId: string) => Promise<LinearConnectResult>
  disconnect: (workspaceId: string) => Promise<void>
}

/** Linear access on the host the Settings picker names. */
export function useHostLinearConnection(hostScope: SettingsHostScope): HostLinearConnection {
  const t = useTranslate()
  const { target, available } = hostScope
  const environmentId = target.kind === 'environment' ? target.environmentId : null
  const hostKey = environmentId ?? LOCAL_HOST_KEY
  const hostLabel = useSettingsHostLabel(target)
  const hostConnected = useRuntimeHostStatusSelector(environmentId, (entry) =>
    environmentId ? isConnectedRuntimeHostState(runtimeHostConnectionStateForEntry(entry)) : true
  )
  const browserHost = environmentId === null && isWebClientLocation()
  const writes = useServerSettingValue({
    environmentId: available ? environmentId : null,
    read: readLinearWrites,
    updateFailedMessage: ''
  })
  const [read, setRead] = useState<{ hostKey: string; read: HostRead } | null>(null)
  const [attempt, setAttempt] = useState(0)
  // A slower answer to an earlier read, or one from the host just left, must not undo a later one.
  const generation = useRef(0)

  useEffect(() => {
    const loaded = ++generation.current
    if (!available) {
      return
    }
    let current = true
    const settle = (next: HostRead): void => {
      if (current && loaded === generation.current) {
        setRead({ hostKey, read: next })
      }
    }
    void Promise.all([
      linearStatusForTarget(
        environmentId ? { kind: 'environment', environmentId } : { kind: 'local' }
      ),
      browserHost ? readBrowserHostLinearWrites() : true
    ]).then(
      ([status, browserHostWrites]) => settle({ state: 'ready', status, browserHostWrites }),
      () => settle({ state: 'error' })
    )
    const listeners = accessChangeListeners.get(hostKey) ?? new Set()
    const reread = (): void => setAttempt((count) => count + 1)
    accessChangeListeners.set(hostKey, listeners.add(reread))
    return () => {
      current = false
      listeners.delete(reread)
      if (listeners.size === 0) {
        accessChangeListeners.delete(hostKey)
      }
    }
    // Lost contact re-reads too: the failed read is what shows the host as unavailable.
  }, [environmentId, hostKey, available, browserHost, attempt, hostConnected])

  const shown: HostRead = read?.hostKey === hostKey ? read.read : { state: 'loading' }
  const unsupportedNote = t(
    'components.integrations.linear.updateHostToChange',
    'Update Orca on {{host}} to change its Linear access from here.',
    { host: hostLabel }
  )
  const refusalFor = (admission: 'unsupported' | 'unreachable'): string =>
    admission === 'unsupported'
      ? unsupportedNote
      : t('automations.hostUnreachable', "Couldn't reach {{host}}. Try again once it's back.", {
          host: hostLabel
        })
  const settingsUnreadable = environmentId !== null && writes.setting.state === 'error'
  const unreachable = !available || shown.state === 'error' || settingsUnreadable
  const checking =
    !unreachable &&
    (shown.state === 'loading' || (environmentId !== null && writes.setting.state === 'loading'))
  const refusesWrites =
    environmentId !== null
      ? writes.setting.state === 'ready' && !writes.setting.value
      : shown.state === 'ready' && !shown.browserHostWrites

  return {
    hostKey,
    hostLabel,
    remote: environmentId !== null,
    // Nothing of the host is shown, or testable, until it has said whether it takes changes.
    status: shown.state === 'ready' && !checking ? shown.status : NOT_CONNECTED,
    checking,
    unreachableNote: !available
      ? t(
          'auto.components.settings.SettingsHostScopePicker.unavailableNotice',
          'This server is no longer saved, so nothing can be shown for it. Choose another host at the top of Settings.'
        )
      : unreachable
        ? t(
            'components.integrations.linear.hostUnreachable',
            "Couldn't read Linear access from {{host}}. Nothing from this computer is shown in its place.",
            { host: hostLabel }
          )
        : null,
    writeBlockedNote: refusesWrites ? unsupportedNote : null,
    recheck: () => {
      setRead(null)
      writes.retry()
      setAttempt((count) => count + 1)
    },
    connect: async (apiKey) => {
      const admission = await admitLinearWrite(environmentId, browserHost)
      if (typeof admission === 'string') {
        return { ok: false, error: refusalFor(admission) }
      }
      try {
        const result = await linearConnectForTarget(target, apiKey, admission.pin)
        if (result.ok) {
          announceLinearAccessChange(hostKey)
        }
        return result
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    // A test can rewrite or drop the stored key, so the host and the store are read again after it.
    test: (workspaceId) =>
      linearTestConnectionForTarget(target, workspaceId)
        .catch((error: unknown): LinearConnectResult => ({ ok: false, error: errorMessage(error) }))
        .finally(() => announceLinearAccessChange(hostKey)),
    disconnect: async (workspaceId) => {
      const admission = await admitLinearWrite(environmentId, browserHost)
      if (typeof admission === 'string') {
        throw new Error(refusalFor(admission))
      }
      // A refused or lost disconnect re-reads too, so the row shows what the host still has.
      await linearDisconnectForTarget(target, workspaceId, admission.pin).finally(() =>
        announceLinearAccessChange(hostKey)
      )
    }
  }
}
