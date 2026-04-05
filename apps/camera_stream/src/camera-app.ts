import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import { withTimeout } from '../../_shared/async'
import { appendEventLog } from '../../_shared/log'

type SetStatus = (text: string) => void

// Even G2 image container max: width 20-200, height 20-100
const IMAGE_WIDTH = 200
const IMAGE_HEIGHT = 100
const IMAGE_CONTAINER_ID = 1
const IMAGE_CONTAINER_NAME = 'cam-img'

const TEXT_CONTAINER_ID = 2
const TEXT_CONTAINER_NAME = 'vlm-text'

type CameraClient = {
  mode: 'bridge' | 'mock'
  start: () => Promise<void>
  updateImage: (data: number[], width: number, height: number) => Promise<void>
  updateText: (text: string) => Promise<void>
}

export type CameraActions = {
  connect: () => Promise<void>
  connectRelay: (serverUrl: string) => void
  disconnectRelay: () => void
  sendSettings: (settings: { gamma: number; dither: boolean }) => void
  requestVLM: (prompt?: string) => void
  setApiKey: (key: string) => void
  toggleAutoVLM: (enabled: boolean, prompt?: string) => void
}

let cameraClient: CameraClient | null = null
let ws: WebSocket | null = null
let onImageFrame: ((data: number[], w: number, h: number) => void) | null = null
let onVLMResponse: ((description: string | null, error: string | null) => void) | null = null
let onVLMStatus: ((status: string) => void) | null = null
let onVLMAutoChange: ((enabled: boolean) => void) | null = null

function getMockClient(): CameraClient {
  return {
    mode: 'mock',
    async start() {
      appendEventLog('Camera: mock mode active')
    },
    async updateImage(_data, _w, _h) {},
    async updateText(_text) {},
  }
}

function getBridgeClient(bridge: EvenAppBridge): CameraClient {
  let pageCreated = false
  let renderInFlight = false

  // Layout: image top-center, text below
  // Display: 576x288, image: 200x100 at top, text: below image
  const IMAGE_Y = 8
  const TEXT_Y = IMAGE_Y + IMAGE_HEIGHT + 8  // 116

  async function ensurePage() {
    const payload = {
      containerTotalNum: 2,
      imageObject: [new ImageContainerProperty({
        containerID: IMAGE_CONTAINER_ID,
        containerName: IMAGE_CONTAINER_NAME,
        xPosition: Math.floor((576 - IMAGE_WIDTH) / 2),
        yPosition: IMAGE_Y,
        width: IMAGE_WIDTH,
        height: IMAGE_HEIGHT,
      })],
      textObject: [new TextContainerProperty({
        containerID: TEXT_CONTAINER_ID,
        containerName: TEXT_CONTAINER_NAME,
        content: '',
        xPosition: 8,
        yPosition: TEXT_Y,
        width: 560,
        height: 288 - TEXT_Y - 8,
        isEventCapture: 0,
      })],
    }

    if (!pageCreated) {
      await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(payload))
      pageCreated = true
    } else {
      await bridge.rebuildPageContainer(new RebuildPageContainer(payload))
    }
  }

  return {
    mode: 'bridge',
    async start() {
      await ensurePage()
    },

    async updateImage(data, _width, _height) {
      if (renderInFlight) return
      renderInFlight = true
      try {
        if (!pageCreated) {
          await ensurePage()
        }
        await bridge.updateImageRawData(new ImageRawDataUpdate({
          containerID: IMAGE_CONTAINER_ID,
          containerName: IMAGE_CONTAINER_NAME,
          imageData: data,
        }))
      } catch (err) {
        console.error('[camera] image update failed', err)
      } finally {
        renderInFlight = false
      }
    },

    async updateText(text: string) {
      try {
        await bridge.textContainerUpgrade(new TextContainerUpgrade({
          containerID: TEXT_CONTAINER_ID,
          containerName: TEXT_CONTAINER_NAME,
          content: text,
          contentOffset: 0,
          contentLength: text.length,
        }))
      } catch (err) {
        console.error('[camera] text update failed', err)
      }
    },
  }
}

async function initCamera(timeoutMs = 4000): Promise<CameraClient> {
  try {
    const bridge = await withTimeout(waitForEvenAppBridge(), timeoutMs)
    if (!cameraClient || cameraClient.mode !== 'bridge') {
      cameraClient = getBridgeClient(bridge)
    }
    return cameraClient
  } catch {
    return getMockClient()
  }
}

export function createCameraActions(
  setStatus: SetStatus,
  onImagePreview: (data: number[], width: number, height: number) => void,
  vlmCallbacks?: {
    onResponse: (description: string | null, error: string | null) => void
    onStatus: (status: string) => void
    onAutoChange: (enabled: boolean) => void
  },
): CameraActions {
  if (vlmCallbacks) {
    onVLMResponse = vlmCallbacks.onResponse
    onVLMStatus = vlmCallbacks.onStatus
    onVLMAutoChange = vlmCallbacks.onAutoChange
  }

  onImageFrame = (data, w, h) => {
    onImagePreview(data, w, h)
    if (cameraClient) {
      void cameraClient.updateImage(data, w, h)
    }
  }

  return {
    async connect() {
      setStatus('Camera: connecting to Even bridge...')
      appendEventLog('Camera: connect requested')

      try {
        const client = await initCamera()
        cameraClient = client
        await client.start()

        if (client.mode === 'bridge') {
          setStatus('Camera: connected to glasses. Start relay server and iPhone camera.')
          appendEventLog('Camera: bridge connected')
        } else {
          setStatus('Camera: mock mode (bridge unavailable). Relay preview still works.')
          appendEventLog('Camera: mock mode')
        }
      } catch (err) {
        console.error(err)
        setStatus('Camera: connection failed')
      }
    },

    connectRelay(serverUrl) {
      if (ws) { ws.close(); ws = null }

      setStatus(`Camera: connecting to relay ${serverUrl}...`)
      appendEventLog(`Camera: relay connecting to ${serverUrl}`)

      ws = new WebSocket(`${serverUrl}?role=viewer`)

      ws.onopen = () => {
        setStatus('Camera: relay connected. Waiting for frames...')
        appendEventLog('Camera: relay connected')
      }

      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data)
          if (msg.type === 'frame' && msg.image && onImageFrame) {
            onImageFrame(msg.image.data, msg.image.width, msg.image.height)
          } else if (msg.type === 'vlm_response') {
            // Update text below camera on glasses
            if (msg.description && cameraClient) {
              void cameraClient.updateText(msg.description)
            }
            onVLMResponse?.(msg.description ?? null, msg.error ?? null)
          } else if (msg.type === 'vlm_status') {
            onVLMStatus?.(msg.status)
          } else if (msg.type === 'api_key_status') {
            onVLMStatus?.(msg.set ? 'APIキー設定済み' : 'APIキー未設定')
          } else if (msg.type === 'vlm_auto') {
            onVLMAutoChange?.(msg.enabled)
          }
        } catch {}
      }

      ws.onerror = () => {
        setStatus('Camera: relay connection error')
      }

      ws.onclose = () => {
        setStatus('Camera: relay disconnected')
        appendEventLog('Camera: relay disconnected')
      }
    },

    disconnectRelay() {
      if (ws) { ws.close(); ws = null }
      setStatus('Camera: relay disconnected')
    },

    sendSettings(s) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'settings', ...s }))
      }
    },

    requestVLM(prompt?: string) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'vlm_request', prompt }))
        onVLMStatus?.('分析中...')
      }
    },

    setApiKey(key: string) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'set_api_key', key }))
      }
    },

    toggleAutoVLM(enabled: boolean, prompt?: string) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'vlm_auto_toggle', enabled, prompt }))
      }
    },
  }
}
