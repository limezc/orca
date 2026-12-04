import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { getInflightStatusRequest } from '@/store/slices/linear/linear-slice-request-state'
import type { LinearConnectResult } from '@/runtime/linear/runtime-linear-client'
import {
  linearConnectForTarget,
  linearDisconnectForTarget,
  linearTestConnectionForTarget,
  readBrowserHostLinearWrites,
  readLinearHostWritePin,
  readLinearStatusForTarget,
  type LinearHostWritePin
} from '@/runtime/linear/runtime-linear-account-client'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { runtimeHostConnectionStateForEntry } from '@/runtime/hosts/connections/runtime-host-connection-state'
import {
  getEnvironmentRuntimeContextKey,
  useEnvironmentRuntimeContextKey
} from '@/runtime/hosts/observations/provider-runtime-context'
import { looksLikeAuthError } from '@/store/slices/linear/linear-cache'
import { isIntegrationCredentialDecryptionError } from '../../../../../shared/secure-storage/integration-credential-errors'
import { useRuntimeHostStatusSelector } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { isConnectedRuntimeHostState } from '../../../../../shared/remote-runtime/host-status/runtime-host-connection-state'
import { hostAcceptsIntegrationWrite } from '../../../../../shared/settings/host-owned-integrations'
import type { LinearConnectionStatus } from '../../../../../shared/linear/workspace-types'
import { getLocalExecutionHostLabel } from '../../../../../shared/execution-host/execution-host'
import { errorMessage } from '../../../../../shared/errors/error-message'
import { useScopeServerName } from '../../provider-accounts/use-provider-host-scope'
import type { SettingsHostScope } from '../../settings/host-scope/settings-host-scope'
import {
  useServerSettingValue,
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

/** One status read per change: the store's when it holds (or is loading) this host, else the card's. */
function announceLinearAccessChange(hostKey: string, hostContextKey: string): void {
  const store = useAppStore.getState()
  const storeHoldsHost = store.linearStatusContextKey === hostContextKey
  if (storeHoldsHost || getInflightStatusRequest()?.contextKey === hostContextKey) {
    // Tasks and the pickers read this copy; an answer already on its way may predate the change.
    void store.checkLinearConnection(true)
  }
  if (!storeHoldsHost) {
    accessChangeListeners.get(hostKey)?.forEach((listener) => listener())
  }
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
  | { state: 'ready'; status: LinearConnectionStatus }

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
  const hostContextKey = useEnvironmentRuntimeContextKey(environmentId)
  const hostLabel = useScopeServerName(target) ?? getLocalExecutionHostLabel()
  const browserHost = environmentId === null && isWebClientLocation()
  const hostConnected = useRuntimeHostStatusSelector(environmentId, (entry) =>
    environmentId ? isConnectedRuntimeHostState(runtimeHostConnectionStateForEntry(entry)) : true
  )
  // Regained contact re-reads; contact lost while the card is open needs no read to show as unavailable.
  const [contact, setContact] = useState({ connected: hostConnected, regained: 0, lost: false })
  if (contact.connected !== hostConnected) {
    setContact({
      connected: hostConnected,
      regained: contact.regained + (hostConnected ? 1 : 0),
      lost: !hostConnected
    })
  }
  const regainedContact = contact.regained
  const writes = useServerSettingValue({
    environmentId: available ? environmentId : null,
    read: readLinearWrites,
    updateFailedMessage: ''
  })
  // When the default host is the picked one, the store already holds its status; the card reads none.
  const stored = useAppStore((s) =>
    s.linearStatusContextKey === hostContextKey && s.linearStatusChecked ? s.linearStatus : null
  )
  // A paired browser asks its server once whether it takes changes; the store does not carry that.
  const [browserHostWrites, setBrowserHostWrites] = useState<boolean | null>(null)
  useEffect(() => {
    if (!browserHost) {
      return
    }
    let current = true
    void readBrowserHostLinearWrites().then(
      (accepted) => current && setBrowserHostWrites(accepted),
      () => current && setBrowserHostWrites(false)
    )
    return () => {
      current = false
    }
  }, [browserHost])
  const storedObserved = useAppStore((s) => s.linearStatusObserved)
  const storeHoldsHost = stored !== null
  const [read, setRead] = useState<{ hostKey: string; read: HostRead } | null>(null)
  const [attempt, setAttempt] = useState(0)
  // A slower answer to an earlier read, or one from the host just left, must not undo a later one.
  const generation = useRef(0)

  useEffect(() => {
    const loaded = ++generation.current
    if (!available || storeHoldsHost) {
      return
    }
    let current = true
    const abandoned = new AbortController()
    const reread = (): void => setAttempt((count) => count + 1)
    const settle = (next: HostRead): void => {
      if (current && loaded === generation.current) {
        setRead({ hostKey, read: next })
      }
    }
    // The page's own refresh of the default host starts in this commit, after this effect; when it
    // is reading this host, its answer serves the card, and a dropped one is read here instead.
    void Promise.resolve().then(() => {
      if (!current) {
        return
      }
      const pending = getInflightStatusRequest()
      // Read now, not subscribed: another host's reconnect changes the key's generation, not this host.
      if (pending?.contextKey === getEnvironmentRuntimeContextKey(environmentId)) {
        void pending.promise.finally(() => current && reread())
        return
      }
      void readLinearStatusForTarget(
        environmentId ? { kind: 'environment', environmentId } : { kind: 'local' },
        abandoned.signal
      ).then(
        (status) => settle({ state: 'ready', status }),
        () => settle({ state: 'error' })
      )
    })
    const listeners = accessChangeListeners.get(hostKey) ?? new Set()
    accessChangeListeners.set(hostKey, listeners.add(reread))
    return () => {
      current = false
      abandoned.abort()
      listeners.delete(reread)
      if (listeners.size === 0) {
        accessChangeListeners.delete(hostKey)
      }
    }
  }, [environmentId, hostKey, available, storeHoldsHost, attempt, regainedContact])

  const shown: HostRead = stored
    ? // The store keeps a "not connected" placeholder for a host it could not read.
      storedObserved
      ? { state: 'ready', status: stored }
      : { state: 'error' }
    : read?.hostKey === hostKey
      ? read.read
      : { state: 'loading' }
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
  const unreachable =
    !available || shown.state === 'error' || settingsUnreadable || (contact.lost && !hostConnected)
  const checking =
    !unreachable &&
    (shown.state === 'loading' ||
      (environmentId !== null && writes.setting.state === 'loading') ||
      (browserHost && browserHostWrites === null))
  const refusesWrites =
    environmentId !== null
      ? writes.setting.state === 'ready' && !writes.setting.value
      : browserHost && browserHostWrites === false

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
      writes.retry()
      if (storeHoldsHost) {
        void useAppStore.getState().checkLinearConnection(true)
        return
      }
      setRead(null)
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
          announceLinearAccessChange(hostKey, hostContextKey)
        }
        return result
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    test: async (workspaceId) => {
      try {
        const result = await linearTestConnectionForTarget(target, workspaceId)
        // A test rewrites the key on success and drops one the provider refuses; other failures change nothing.
        if (
          result.ok ||
          looksLikeAuthError(result.error) ||
          isIntegrationCredentialDecryptionError(result.error)
        ) {
          announceLinearAccessChange(hostKey, hostContextKey)
        }
        return result
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    disconnect: async (workspaceId) => {
      const admission = await admitLinearWrite(environmentId, browserHost)
      if (typeof admission === 'string') {
        throw new Error(refusalFor(admission))
      }
      await linearDisconnectForTarget(target, workspaceId, admission.pin)
      announceLinearAccessChange(hostKey, hostContextKey)
    }
  }
}
