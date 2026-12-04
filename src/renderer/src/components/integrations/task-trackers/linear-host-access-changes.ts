import { useAppStore } from '@/store/index'
import { getInflightStatusRequest } from '@/store/slices/linear/linear-slice-request-state'
import { getEnvironmentRuntimeContextKey } from '@/runtime/hosts/observations/provider-runtime-context'
import {
  linearHostWritePin,
  type LinearHostWritePin
} from '@/runtime/linear/runtime-linear-account-client'

export type AccessChange = { removedWorkspaceId?: string }
// A write may finish after its card was replaced (a host switch and back); whichever card shows
// that host then applies the change.
export const accessChangeListeners = new Map<string, Set<(change: AccessChange) => void>>()

/** The store's own actions change the default host and apply the reply in memory, with no re-read. */
export function storeHoldsHost(environmentId: string | null): boolean {
  return (
    useAppStore.getState().linearStatusContextKey === getEnvironmentRuntimeContextKey(environmentId)
  )
}

export function announceLinearAccessChange(
  hostKey: string,
  environmentId: string | null,
  change: AccessChange = {}
): void {
  accessChangeListeners.get(hostKey)?.forEach((listener) => listener(change))
  // A store read of this host still on its way may predate the change.
  if (getInflightStatusRequest()?.contextKey === getEnvironmentRuntimeContextKey(environmentId)) {
    void useAppStore.getState().checkLinearConnection(true)
  }
}

export type WriteAdmission = { pin?: LinearHostWritePin } | 'unsupported' | 'unreachable'

/** Checked right before each change or test against what the card last learned from the host
 *  (re-read whenever contact is regained); the host itself refuses a caller it does not accept. */
export function admitLinearWrite(
  environmentId: string | null,
  host: { reachable: boolean; acceptsWrites: boolean }
): WriteAdmission {
  if (!host.reachable) {
    return 'unreachable'
  }
  if (!host.acceptsWrites) {
    return 'unsupported'
  }
  return environmentId ? { pin: linearHostWritePin(environmentId) } : {}
}
