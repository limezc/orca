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
  readBrowserHostLinearWrites
} from '@/runtime/linear/runtime-linear-account-client'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { runtimeHostConnectionStateForEntry } from '@/runtime/hosts/connections/runtime-host-connection-state'
import { useEnvironmentRuntimeContextKey } from '@/runtime/hosts/observations/provider-runtime-context'
import {
  looksLikeAuthError,
  withoutLinearAccountWorkspaces
} from '@/store/slices/linear/linear-cache'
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

import {
  accessChangeListeners,
  admitLinearWrite,
  announceLinearAccessChange,
  storeHoldsHost,
  type AccessChange
} from './linear-host-access-changes'

const NOT_CONNECTED: LinearConnectionStatus = { connected: false, viewer: null }
const LOCAL_HOST_KEY = 'local'

function readLinearWrites(settings: HostSettingsReply): boolean {
  return hostAcceptsIntegrationWrite(settings, 'linear')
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
  const [read, setRead] = useState<{ hostKey: string; read: HostRead } | null>(null)
  const [recheckCount, setRecheckCount] = useState(0)
  // The next read follows a change or a Re-check, so it must not share one started before it.
  const nextReadFresh = useRef(false)
  // A paired browser asks its server whether it takes changes; the store does not carry that.
  const [browserHostWrites, setBrowserHostWrites] = useState<boolean | 'unread' | null>(null)
  useEffect(() => {
    if (!browserHost) {
      return
    }
    let current = true
    void readBrowserHostLinearWrites().then(
      (accepted) => current && setBrowserHostWrites(accepted),
      () => current && setBrowserHostWrites('unread')
    )
    return () => {
      current = false
    }
  }, [browserHost, recheckCount])
  const storedObserved = useAppStore((s) => s.linearStatusObserved)
  const storeShown = stored !== null
  // A slower answer to an earlier read, or one from the host just left, must not undo a later one.
  const generation = useRef(0)

  useEffect(() => {
    const loaded = ++generation.current
    if (!available || storeShown) {
      return
    }
    let current = true
    const settle = (next: HostRead): void => {
      if (current && loaded === generation.current) {
        setRead({ hostKey, read: next })
      }
    }
    const fresh = nextReadFresh.current
    nextReadFresh.current = false
    const abandoned = new AbortController()
    // After this commit's effects, so the page's own refresh of the default host (a parent effect)
    // has started and the card shares that read instead of sending a second one.
    void Promise.resolve()
      .then(() =>
        linearStatusForTarget(
          environmentId ? { kind: 'environment', environmentId } : { kind: 'local' },
          { join: !fresh, admissionSignal: abandoned.signal }
        )
      )
      .then(
        (status) => settle({ state: 'ready', status }),
        () => settle({ state: 'error' })
      )
    const listeners = accessChangeListeners.get(hostKey) ?? new Set()
    const applyChange = ({ removedWorkspaceId }: AccessChange): void => {
      if (removedWorkspaceId === undefined) {
        nextReadFresh.current = true
        setRecheckCount((count) => count + 1)
        return
      }
      // A removal needs no read: the host's answer is the row gone.
      generation.current += 1
      setRead((prev) =>
        prev?.hostKey === hostKey && prev.read.state === 'ready'
          ? {
              hostKey,
              read: {
                state: 'ready',
                status: withoutLinearAccountWorkspaces(prev.read.status, [removedWorkspaceId])
              }
            }
          : prev
      )
    }
    accessChangeListeners.set(hostKey, listeners.add(applyChange))
    return () => {
      current = false
      abandoned.abort()
      listeners.delete(applyChange)
      if (listeners.size === 0) {
        accessChangeListeners.delete(hostKey)
      }
    }
  }, [environmentId, hostKey, available, storeShown, recheckCount, regainedContact])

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
    !available ||
    shown.state === 'error' ||
    settingsUnreadable ||
    browserHostWrites === 'unread' ||
    (contact.lost && !hostConnected)
  const checking =
    !unreachable &&
    (shown.state === 'loading' ||
      (environmentId !== null && writes.setting.state === 'loading') ||
      (browserHost && browserHostWrites === null))
  const refusesWrites =
    environmentId !== null
      ? writes.setting.state === 'ready' && !writes.setting.value
      : browserHost && browserHostWrites === false

  const hostNow = {
    reachable: !unreachable,
    acceptsWrites:
      environmentId !== null
        ? writes.setting.state === 'ready' && writes.setting.value
        : !browserHost || browserHostWrites === true
  }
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
      nextReadFresh.current = true
      setRecheckCount((count) => count + 1)
      if (storeShown) {
        void useAppStore.getState().checkLinearConnection(true)
        return
      }
      setRead(null)
    },
    connect: async (apiKey) => {
      const admission = admitLinearWrite(environmentId, hostNow)
      if (typeof admission === 'string') {
        return { ok: false, error: refusalFor(admission) }
      }
      if (storeHoldsHost(environmentId)) {
        return useAppStore.getState().connectLinear(apiKey)
      }
      try {
        const result = await linearConnectForTarget(target, apiKey, admission.pin)
        if (result.ok) {
          announceLinearAccessChange(hostKey, environmentId)
        }
        return result
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    test: async (workspaceId) => {
      // A test can replace or drop the stored key, so it is admitted like a change.
      const admission = admitLinearWrite(environmentId, hostNow)
      if (typeof admission === 'string') {
        return { ok: false, error: refusalFor(admission) }
      }
      if (storeHoldsHost(environmentId)) {
        return useAppStore.getState().testLinearConnection(workspaceId)
      }
      try {
        const result = await linearTestConnectionForTarget(target, workspaceId)
        // A test drops a key the provider refuses; nothing the card shows changes otherwise.
        if (
          !result.ok &&
          (looksLikeAuthError(result.error) || isIntegrationCredentialDecryptionError(result.error))
        ) {
          announceLinearAccessChange(hostKey, environmentId)
        }
        return result
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
    disconnect: async (workspaceId) => {
      const admission = admitLinearWrite(environmentId, hostNow)
      if (typeof admission === 'string') {
        throw new Error(refusalFor(admission))
      }
      if (storeHoldsHost(environmentId)) {
        return useAppStore.getState().disconnectLinearWorkspace(workspaceId)
      }
      await linearDisconnectForTarget(target, workspaceId, admission.pin)
      announceLinearAccessChange(hostKey, environmentId, { removedWorkspaceId: workspaceId })
    }
  }
}
