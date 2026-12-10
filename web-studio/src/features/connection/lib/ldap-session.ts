import type { ConnectionDraft } from '#/features/connection/lib/types'
import {
  readSessionSecret,
  removeSessionSecret,
  writeSessionSecret,
} from '#/shared/lib/session-secret-storage'

const LDAP_SESSION_KEY_PREFIX = 'ov_studio_ldap_basic:'

function ldapSessionKey(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '')
  return normalized ? `${LDAP_SESSION_KEY_PREFIX}${normalized}` : ''
}

export function writeLdapSessionCredential(
  baseUrl: string,
  basicToken: string,
): void {
  const key = ldapSessionKey(baseUrl)
  if (!key) return
  writeSessionSecret(key, basicToken.trim())
}

export function readLdapSessionCredential(baseUrl: string): string {
  const key = ldapSessionKey(baseUrl)
  if (!key) return ''
  return readSessionSecret(key)
}

export function clearLdapSessionCredential(baseUrl: string): void {
  const key = ldapSessionKey(baseUrl)
  if (!key) return
  removeSessionSecret(key)
}

/** Never persist LDAP Basic credentials into localStorage (even on HTTP origins). */
export function stripLdapSecretForDisk(
  connection: ConnectionDraft,
): ConnectionDraft {
  if (connection.authMode !== 'ldap') {
    return connection
  }
  return {
    ...connection,
    apiKey: '',
    adminApiKey: '',
  }
}

/** Restore an LDAP connection's Basic credential from encrypted sessionStorage. */
export function hydrateLdapSecretFromSession(
  connection: ConnectionDraft,
): ConnectionDraft {
  if (connection.authMode !== 'ldap' || connection.apiKey.trim()) {
    return connection
  }
  const sessionToken = readLdapSessionCredential(connection.baseUrl)
  return sessionToken ? { ...connection, apiKey: sessionToken } : connection
}
