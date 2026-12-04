/** Integrations whose account Settings reads from, and changes on, the host its picker names. */
export const HOST_OWNED_INTEGRATIONS = ['linear'] as const
export type HostOwnedIntegration = (typeof HOST_OWNED_INTEGRATIONS)[number]

/** Sent with a host's settings: the integrations whose credential changes it takes from a paired
 *  person, and refuses from an agent's CLI. */
export type ReportedHostOwnedIntegrations = { hostIntegrationWrites: HostOwnedIntegration[] }

export function projectHostOwnedIntegrations(): ReportedHostOwnedIntegrations {
  return { hostIntegrationWrites: [...HOST_OWNED_INTEGRATIONS] }
}

/** False for an older host, which would save the credential without checking who asked. */
export function hostAcceptsIntegrationWrite(
  settings: Readonly<Record<string, unknown>>,
  integration: HostOwnedIntegration
): boolean {
  const accepted = settings.hostIntegrationWrites
  return Array.isArray(accepted) && accepted.includes(integration)
}
