import './styles.css'
import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { CallAssistantController } from './glasses/controller'
import { isSettingsComplete, validateSettings, type Settings } from './lib/protocol'
import { SettingsView } from './phone/settings'
import {
  bridgeStorage,
  browserStorage,
  defaultServerUrl,
  loadSettings,
  saveSettings,
  type StorageBackend,
} from './lib/storage'

function hasFlutterHandler(): boolean {
  const w = window as unknown as { flutter_inappwebview?: { callHandler?: unknown } }
  return typeof w.flutter_inappwebview?.callHandler === 'function'
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge_timeout')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

async function bootstrap(): Promise<void> {
  const root = document.getElementById('app')
  if (!root) return

  let bridge: EvenAppBridge | null = null
  if (hasFlutterHandler()) {
    try {
      bridge = await withTimeout(waitForEvenAppBridge(), 5000)
    } catch (err) {
      console.warn('[call-secretary] Even app bridge not ready', err)
    }
  }
  const preview = bridge === null
  const store: StorageBackend = bridge ? bridgeStorage(bridge) : browserStorage()
  let settings: Settings = await loadSettings(store)

  let controller: CallAssistantController | null = null

  const view: SettingsView = new SettingsView({
    root,
    preview,
    initialSettings: settings,
    defaultServerUrl: defaultServerUrl(),
    bridge,
    onSave: async (next) => {
      const result = validateSettings(next)
      if (!result.ok) throw new Error(Object.values(result.errors)[0] ?? '설정이 올바르지 않습니다.')
      await saveSettings(store, next)
      settings = await loadSettings(store)
      if (controller) await controller.applySettings(settings)
    },
  })

  if (controller === null && bridge) {
    controller = new CallAssistantController({
      bridge,
      store,
      settings,
      onStatus: (snapshot) => {
        const serverPatch =
          snapshot.lastRefreshAt !== null && !snapshot.lastError
            ? {
                server: 'ok' as const,
                serverDetail: `연결됨 (${snapshot.callsCount}건)`,
                callsCount: snapshot.callsCount,
              }
            : snapshot.lastError
              ? {
                  server: 'error' as const,
                  serverDetail: snapshot.lastError,
                }
              : isSettingsComplete(settings)
                ? {
                    server: 'checking' as const,
                    serverDetail: '서버 연결 확인 중...',
                  }
                : {
                    server: 'unconfigured' as const,
                    serverDetail: '설정을 저장하면 연결 상태를 확인합니다.',
                  }
        view.setStatus({
          ...serverPatch,
          glassesScreen: snapshot.screen,
          lastRefreshAt: snapshot.lastRefreshAt,
          lastError: snapshot.lastError,
        })
      },
    })
    // Keep the phone settings UI responsive: the controller renders its
    // loading screen and fetches calls on its own. Log any rejection so a
    // bridge failure never disappears as an unhandled promise rejection.
    void controller.start().catch((err) => console.error('[call-secretary] controller start error', err))
  } else if (!isSettingsComplete(settings)) {
    view.setStatus({ server: 'unconfigured', serverDetail: '설정을 저장하면 연결 상태를 확인합니다.' })
  }

  window.addEventListener('beforeunload', () => {
    void controller?.stop()
  })
}

void bootstrap()
