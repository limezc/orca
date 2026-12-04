import { useAppStore } from '@/store/index'
import { getInflightStatusRequest } from '@/store/slices/linear/linear-slice-request-state'
import { getEnvironmentRuntimeContextKey } from '@/runtime/hosts/observations/provider-runtime-context'
import {
  readLinearHostWritePin,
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

/** Asked right before each change or test, so a host that changed since the card loaded is not
 *  written blind. `browserWrites`: a paired browser's own host is its server, already asked when
 *  the card loaded; asking again could answer for another server than the one the call reaches. */
export async function admitLinearWrite(
  environmentId: string | null,
  browserWrites: boolean
): Promise<WriteAdmission> {
  if (!environmentId) {
    return browserWrites ? {} : 'unsupported'
  }
  try {
    const pin = await readLinearHostWritePin(environmentId)
    return pin ? { pin } : 'unsupported'
  } catch {
    return 'unreachable'
  }
}
