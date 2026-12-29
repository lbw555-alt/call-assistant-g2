import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { DEFAULT_ACCESS_KEY, DEFAULT_SERVER_URL, STORAGE_KEYS, type Settings } from './protocol'

/** Storage backend: the Even App bridge in glasses WebView, or browser localStorage. */
export interface StorageBackend {
  get(key: string): Promise<string>
  set(key: string, value: string): Promise<void>
}

export function bridgeStorage(bridge: EvenAppBridge): StorageBackend {
  return {
    get: (key) => bridge.getLocalStorage(key).catch(() => ''),
    set: async (key, value) => {
      const ok = await bridge.setLocalStorage(key, value)
      if (!ok) throw new Error(`저장 실패: ${key}`)
    },
  }
}

export function browserStorage(): StorageBackend {
  return {
    get: async (key) => {
      try {
        return window.localStorage.getItem(key) ?? ''
      } catch {
        return ''
      }
    },
    set: async (key, value) => {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        /* ignore quota errors in preview */
      }
    },
  }
}

export function defaultServerUrl(): string {
  const fromEnv = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_DEFAULT_SERVER_URL
  return fromEnv || DEFAULT_SERVER_URL
}

export function defaultAccessKey(): string {
  const fromEnv = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_DEFAULT_ACCESS_KEY
  return fromEnv || DEFAULT_ACCESS_KEY
}

/** Stored settings, or the built-in defaults so the app works with zero setup. */
export async function loadSettings(store: StorageBackend): Promise<Settings> {
  const [serverUrl, accessKey] = await Promise.all([store.get(STORAGE_KEYS.serverUrl), store.get(STORAGE_KEYS.accessKey)])
  return {
    serverUrl: serverUrl || defaultServerUrl(),
    accessKey: accessKey || defaultAccessKey(),
  }
}

export async function saveSettings(store: StorageBackend, settings: Settings): Promise<void> {
  await Promise.all([
    store.set(STORAGE_KEYS.serverUrl, settings.serverUrl.trim().replace(/\/+$/, '')),
    store.set(STORAGE_KEYS.accessKey, settings.accessKey.trim()),
  ])
}
