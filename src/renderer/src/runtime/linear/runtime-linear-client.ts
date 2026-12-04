import type { LinearIssue } from '../../../../shared/linear/issue-types'
import type { LinearProjectDetail } from '../../../../shared/linear/project-types'
import type {
  LinearCollectionResult,
  LinearConnectionStatus,
  LinearViewer,
  LinearWorkspace,
  LinearWorkspaceSelection
} from '../../../../shared/linear/workspace-types'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { getEnvironmentRuntimeContextKey } from '../hosts/observations/provider-runtime-context'
import { getRuntimeEnvironmentRevision } from '../rpc/environment-revisions/runtime-environment-revision'
import { runtimeEnvironmentSupportsCapability } from '../rpc/compatibility/runtime-capability-proof'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import {
  rowLessSourceTarget,
  type RowLessSource as RuntimeLinearSettings
} from '@/runtime/hosts/selection/default-creation-host'
import { isRuntimeProviderSearchQueryWithinLimit } from '../issue-search/runtime-provider-search-bounds'
import type { LinearIssueAttributeFilter } from '../../../../shared/linear/issue-attribute-filter'
import {
  canonicalizeLinearIssueAttributeFilter,
  isEmptyLinearIssueAttributeFilter
} from '../../../../shared/linear/issue-attribute-filter'
import { LINEAR_ISSUE_ATTRIBUTE_FILTER_RUNTIME_CAPABILITY } from '../../../../shared/work-items/task-source-runtime-capabilities'

// Stores swallow ordinary read failures; rethrow typed mixed-version refusal so UI offers upgrade instead of falsely empty filtered results.
export class LinearIssueAttributeFilterUnsupportedError extends Error {
  constructor(message = 'This remote runtime must be updated to filter Linear issues.') {
    super(message)
    this.name = 'LinearIssueAttributeFilterUnsupportedError'
  }
}

export function isLinearIssueAttributeFilterUnsupportedError(
  error: unknown
): error is LinearIssueAttributeFilterUnsupportedError {
  return error instanceof LinearIssueAttributeFilterUnsupportedError
}

export type LinearIssueFilter = 'assigned' | 'created' | 'all' | 'completed'
export type LinearConnectResult =
  | { ok: true; viewer: LinearViewer; workspace?: LinearWorkspace }
  | { ok: false; error: string }
export type LinearCreateIssueResult =
  | { ok: true; id: string; identifier: string; title: string; url: string }
  | { ok: false; error: string }
export type LinearCreateProjectResult =
  | { ok: true; project: LinearProjectDetail }
  | { ok: false; error: string }
export type LinearMutationResult = { ok: true } | { ok: false; error: string }
export type LinearCommentResult = { ok: true; id: string } | { ok: false; error: string }
export type LinearReadOptions = { force?: boolean }

export function linearReadForce(options?: LinearReadOptions): { force: true } | {} {
  return options?.force ? { force: true } : {}
}

export function getLinearRuntimeTarget(source: RuntimeLinearSettings): RuntimeClientTarget {
  return rowLessSourceTarget(source)
}

function normalizeLinearIssueCollectionResult(
  result: unknown
): LinearCollectionResult<LinearIssue> {
  if (Array.isArray(result)) {
    return { items: result as LinearIssue[] }
  }
  if (!result || typeof result !== 'object') {
    return { items: [] }
  }
  const collection = result as Partial<LinearCollectionResult<LinearIssue>>
  if (!Array.isArray(collection.items)) {
    return { items: [] }
  }
  return {
    items: collection.items,
    ...(Array.isArray(collection.errors) ? { errors: collection.errors } : {}),
    ...(typeof collection.hasMore === 'boolean' ? { hasMore: collection.hasMore } : {})
  }
}

/** `join`: share a status read of the same host session that is already under way (two views
 *  opening together); never set it for a read that must postdate a change. `leaving`: aborts when
 *  this reader goes away; a read not yet sent is dropped once every reader of it has left. */
export type LinearStatusReadOptions = { join?: boolean; leaving?: AbortSignal }

type StatusReadUnderWay = {
  result: Promise<LinearConnectionStatus>
  admission: AbortController
  /** Readers still waiting; a reader with no `leaving` signal keeps the read for good. */
  readers: number
}
const statusReadsUnderWay = new Map<string, StatusReadUnderWay>()

export async function linearStatus(
  settings: RuntimeLinearSettings,
  options?: LinearStatusReadOptions
): Promise<LinearConnectionStatus> {
  return linearStatusForTarget(getLinearRuntimeTarget(settings), options)
}

// A reconnected or re-paired host is not the one an earlier read was sent to.
function statusReadHost(target: RuntimeClientTarget): string {
  const environmentId = target.kind === 'environment' ? target.environmentId : null
  return `${getEnvironmentRuntimeContextKey(environmentId)}@${
    environmentId ? getRuntimeEnvironmentRevision(environmentId) : ''
  }`
}

/** After a change on the host, a read started before it must not answer a view that opens later. */
export function forgetLinearStatusReadsUnderWay(target: RuntimeClientTarget): void {
  statusReadsUnderWay.delete(statusReadHost(target))
}

export async function linearStatusForTarget(
  target: RuntimeClientTarget,
  options?: LinearStatusReadOptions
): Promise<LinearConnectionStatus> {
  const host = statusReadHost(target)
  let read = options?.join ? statusReadsUnderWay.get(host) : undefined
  if (!read) {
    const started: StatusReadUnderWay = {
      result: Promise.resolve({ connected: false, viewer: null }),
      admission: new AbortController(),
      readers: 0
    }
    started.result = (
      target.kind === 'environment'
        ? callRuntimeRpc<LinearConnectionStatus>(target, 'linear.status', undefined, {
            timeoutMs: 15_000,
            admissionSignal: started.admission.signal
          })
        : window.api.linear.status()
    ).finally(() => {
      if (statusReadsUnderWay.get(host) === started) {
        statusReadsUnderWay.delete(host)
      }
    })
    statusReadsUnderWay.set(host, started)
    read = started
  }
  const joined = read
  if (!options?.leaving) {
    joined.readers = Number.POSITIVE_INFINITY
  } else {
    joined.readers += 1
    options.leaving.addEventListener(
      'abort',
      () => {
        joined.readers -= 1
        if (joined.readers <= 0) {
          // Dropped at once, so a reader arriving in the same turn starts its own read.
          if (statusReadsUnderWay.get(host) === joined) {
            statusReadsUnderWay.delete(host)
          }
          joined.admission.abort()
        }
      },
      { once: true }
    )
  }
  return joined.result
}

export async function linearTestConnection(
  settings: RuntimeLinearSettings,
  workspaceId?: string | null
): Promise<LinearConnectResult> {
  const target = getLinearRuntimeTarget(settings)
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearConnectResult>(
        target,
        'linear.testConnection',
        workspaceId ? { workspaceId } : undefined,
        {
          timeoutMs: 30_000
        }
      )
    : window.api.linear.testConnection(workspaceId ? { workspaceId } : undefined)
}

export async function linearConnect(
  settings: RuntimeLinearSettings,
  apiKey: string
): Promise<LinearConnectResult> {
  const target = getLinearRuntimeTarget(settings)
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearConnectResult>(
        target,
        'linear.connect',
        { apiKey },
        { timeoutMs: 30_000 }
      )
    : window.api.linear.connect({ apiKey })
}

export async function linearDisconnect(settings: RuntimeLinearSettings): Promise<void> {
  return linearDisconnectWorkspace(settings)
}

export async function linearDisconnectWorkspace(
  settings: RuntimeLinearSettings,
  workspaceId?: string | null
): Promise<void> {
  const target = getLinearRuntimeTarget(settings)
  if (target.kind === 'environment') {
    await callRuntimeRpc<{ ok: true }>(
      target,
      'linear.disconnect',
      workspaceId ? { workspaceId } : undefined,
      {
        timeoutMs: 15_000
      }
    )
    return
  }
  await window.api.linear.disconnect(workspaceId ? { workspaceId } : undefined)
}

export async function linearSelectWorkspace(
  settings: RuntimeLinearSettings,
  workspaceId: LinearWorkspaceSelection
): Promise<LinearConnectionStatus> {
  const target = getLinearRuntimeTarget(settings)
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearConnectionStatus>(
        target,
        'linear.selectWorkspace',
        { workspaceId },
        { timeoutMs: 15_000 }
      )
    : window.api.linear.selectWorkspace({ workspaceId })
}

export async function linearSearchIssues(
  settings: RuntimeLinearSettings,
  query: string,
  limit?: number,
  workspaceId?: LinearWorkspaceSelection | null
): Promise<LinearIssue[]> {
  return linearSearchIssuesForTarget(getLinearRuntimeTarget(settings), query, limit, workspaceId)
}

export async function linearSearchIssuesForTarget(
  target: RuntimeClientTarget,
  query: string,
  limit?: number,
  workspaceId?: LinearWorkspaceSelection | null
): Promise<LinearIssue[]> {
  if (!isRuntimeProviderSearchQueryWithinLimit(query)) {
    return []
  }
  return target.kind === 'environment'
    ? callRuntimeRpc<LinearIssue[]>(
        target,
        'linear.searchIssues',
        { query, limit, workspaceId: workspaceId ?? undefined },
        { timeoutMs: 30_000 }
      )
    : window.api.linear.searchIssues({ query, limit, workspaceId: workspaceId ?? undefined })
}

export async function linearListIssues(
  settings: RuntimeLinearSettings,
  filter?: LinearIssueFilter,
  limit?: number,
  workspaceId?: LinearWorkspaceSelection | null,
  attributeFilter?: LinearIssueAttributeFilter | null
): Promise<LinearCollectionResult<LinearIssue>> {
  const target = getLinearRuntimeTarget(settings)
  const canonicalAttributeFilter =
    attributeFilter && !isEmptyLinearIssueAttributeFilter(attributeFilter)
      ? canonicalizeLinearIssueAttributeFilter(attributeFilter)
      : undefined
  const payload = {
    filter,
    limit,
    workspaceId: workspaceId ?? undefined,
    ...(canonicalAttributeFilter ? { attributeFilter: canonicalAttributeFilter } : {})
  }
  if (
    target.kind === 'environment' &&
    canonicalAttributeFilter &&
    !(await runtimeEnvironmentSupportsCapability(
      target.environmentId,
      LINEAR_ISSUE_ATTRIBUTE_FILTER_RUNTIME_CAPABILITY,
      30_000
    ))
  ) {
    // Old hosts strip unknown params; refuse here or unfiltered rows would display/cache as filtered.
    throw new LinearIssueAttributeFilterUnsupportedError()
  }
  const result =
    target.kind === 'environment'
      ? await callRuntimeRpc<unknown>(target, 'linear.listIssues', payload, {
          timeoutMs: 30_000
        })
      : await window.api.linear.listIssues(payload)
  return normalizeLinearIssueCollectionResult(result)
}
