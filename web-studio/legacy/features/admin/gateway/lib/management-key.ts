import i18next from '#legacy/i18n/core'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'

import {
  readSessionSecret,
  removeSessionSecret,
  writeSessionSecret,
} from '../../../../../src/shared/lib/session-secret-storage'

const EVENT = 'gateway-management-key-changed'
const storageKey = (baseUrl: string) =>
  `gateway-management-key:${baseUrl.replace(/\/+$/, '')}`

export function getManagementKey(baseUrl: string): string {
  return readSessionSecret(storageKey(baseUrl))
}

export function setManagementKey(baseUrl: string, key: string) {
  writeSessionSecret(storageKey(baseUrl), key)
  window.dispatchEvent(new Event(EVENT))
}

export function lockManagementKey(baseUrl: string, expired = false) {
  const hadKey = Boolean(getManagementKey(baseUrl))
  removeSessionSecret(storageKey(baseUrl))
  window.dispatchEvent(new Event(EVENT))
  if (expired && hadKey)
    toast.error(i18next.t('management.expired', { ns: 'gateway' }))
}

function subscribe(callback: () => void) {
  window.addEventListener(EVENT, callback)
  return () => window.removeEventListener(EVENT, callback)
}

export function useManagementKey(baseUrl: string) {
  return useSyncExternalStore(
    subscribe,
    () => getManagementKey(baseUrl),
    () => '',
  )
}

/** Opens the unlock dialog that the gateway layout mounts. */
export const MANAGEMENT_UNLOCK_EVENT = 'gateway-management-unlock'

export function requestManagementUnlock() {
  window.dispatchEvent(new Event(MANAGEMENT_UNLOCK_EVENT))
}
