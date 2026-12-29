import './styles.css'
import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { SuiteController } from './glasses/controller'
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
      console.warn('[g2-suite] Even app bridge not ready', err)
    }
  }
  const preview = bridge === null
  const store: StorageBackend = bridge ? bridgeStorage(bridge) : browserStorage()
  let settings: Settings = await loadSettings(store)

  let controller: SuiteController | null = null

  const view: SettingsView = new SettingsView({
    root,
    preview,
    initialSettings: settings,
    defaultServerUrl: defaultServerUrl(),
    onSave: async (next) => {
      const result = validateSettings(next)
      if (!result.ok) throw new Error(Object.values(result.errors)[0] ?? '설정이 올바르지 않습니다.')
      await saveSettings(store, next)
      settings = await loadSettings(store)
      if (controller) await controller.applySettings(settings)
    },
  })

  if (controller === null && bridge) {
    controller = new SuiteController({
      bridge,
      settings,
      onStatus: (snapshot) => {
        view.setStatus({
          glassesScreen: snapshot.screen,
          lastError: snapshot.lastError,
          server: snapshot.lastError
            ? { state: 'error', detail: snapshot.lastError }
            : isSettingsComplete(settings)
              ? { state: 'checking', detail: '안경에서 서버에 연결하는 중…' }
              : { state: 'unconfigured', detail: '설정을 저장하면 연결 상태를 확인합니다.' },
        })
      },
    })
    void controller.start().catch((err) => console.error('[g2-suite] controller start error', err))
  } else if (!isSettingsComplete(settings)) {
    view.setStatus({ server: { state: 'unconfigured', detail: '설정을 저장하면 연결 상태를 확인합니다.' } })
  }

  window.addEventListener('beforeunload', () => {
    controller?.stop()
  })
}

void bootstrap()
