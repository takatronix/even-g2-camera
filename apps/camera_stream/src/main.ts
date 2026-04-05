import './styles.css'
import { createAutoConnector } from '../../_shared/autoconnect'
import {
  applyConnectionPillPhase,
  inferConnectionPillPhaseFromStatus,
  type ConnectionPillPhase,
} from '../../_shared/connection-pill'
import { createCameraActions } from './camera-app'

const appRoot = document.querySelector<HTMLDivElement>('#app')
if (!appRoot) throw new Error('Missing #app')

const defaultServer = localStorage.getItem('relay_server_url') || `ws://${location.hostname}:3030`

appRoot.innerHTML = `
  <header class="hero card">
    <div>
      <p class="eyebrow">Even G2</p>
      <h1 class="page-title">Camera Stream</h1>
      <p class="page-subtitle">Stream iPhone camera to Even G2 glasses as grayscale image.</p>
    </div>
    <div id="hero-pill" class="hero-pill is-ready" aria-live="polite">Ready</div>
  </header>

  <section class="card">
    <div class="top-actions">
      <button id="connect-btn" class="btn btn-primary connect-glasses-btn" type="button">Connect glasses</button>
    </div>
  </section>

  <section class="card">
    <h2 style="font-size:14px;margin-bottom:8px;">Relay Server</h2>
    <div class="server-input">
      <input id="server-url" type="text" value="${defaultServer}" placeholder="ws://host:3030" />
      <button id="relay-btn" class="btn btn-primary" type="button">Connect</button>
      <button id="relay-stop-btn" class="btn" type="button">Stop</button>
    </div>
    <p id="status" class="status">Camera stream ready</p>
  </section>

  <section class="card">
    <h2 style="font-size:14px;margin-bottom:8px;">Image Settings</h2>
    <div style="display:flex;flex-direction:column;gap:8px;">
      <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
        Brightness: <input id="brightness-slider" type="range" min="0.1" max="1.0" step="0.05" value="0.4" style="flex:1;" />
        <span id="brightness-value" style="min-width:32px;">0.4</span>
      </label>
      <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
        <input id="dither-check" type="checkbox" checked /> Dithering (Floyd-Steinberg)
      </label>
    </div>
  </section>

  <section class="card">
    <h2 style="font-size:14px;margin-bottom:8px;">Preview</h2>
    <canvas id="image-preview" width="288" height="144" style="border-radius:6px;background:#000;width:100%;max-width:400px;image-rendering:pixelated;"></canvas>
  </section>

  <section class="card">
    <h2 style="font-size:14px;margin-bottom:8px;">VLM (Vision Language Model)</h2>
    <div class="server-input" style="margin-bottom:8px;">
      <input id="api-key" type="password" placeholder="OpenAI API Key (sk-...)" style="flex:1;" />
      <button id="api-key-btn" class="btn" type="button">Set Key</button>
    </div>
    <p id="api-key-status" class="status" style="font-size:12px;color:#888;"></p>
    <div class="server-input" style="margin-top:8px;">
      <input id="vlm-prompt" type="text" value="この画像に何が写っていますか？日本語で簡潔に説明してください。" placeholder="プロンプトを入力..." />
    </div>
    <div style="display:flex;gap:8px;margin-top:8px;align-items:center;">
      <button id="vlm-btn" class="btn" type="button">1回だけ</button>
      <button id="vlm-auto-btn" class="btn btn-primary" type="button">自動分析 開始</button>
    </div>
    <p id="vlm-status" class="status" style="margin-top:8px;"></p>
    <div id="vlm-result" style="margin-top:8px;padding:12px;background:#1a1a1a;border-radius:6px;font-size:13px;color:#eee;display:none;white-space:pre-wrap;"></div>
  </section>

  <section class="card">
    <p class="log-title">Event Log</p>
    <pre id="event-log" aria-live="polite"></pre>
  </section>
`

const statusEl = document.querySelector<HTMLParagraphElement>('#status')!
const heroPillEl = document.querySelector<HTMLDivElement>('#hero-pill')!
const connectBtn = document.querySelector<HTMLButtonElement>('#connect-btn')!
const serverUrlInput = document.querySelector<HTMLInputElement>('#server-url')!
const relayBtn = document.querySelector<HTMLButtonElement>('#relay-btn')!
const relayStopBtn = document.querySelector<HTMLButtonElement>('#relay-stop-btn')!
const imagePreview = document.querySelector<HTMLCanvasElement>('#image-preview')!
const imageCtx = imagePreview.getContext('2d')!
const brightnessSlider = document.querySelector<HTMLInputElement>('#brightness-slider')!
const brightnessValue = document.querySelector<HTMLSpanElement>('#brightness-value')!
const ditherCheck = document.querySelector<HTMLInputElement>('#dither-check')!
const vlmBtn = document.querySelector<HTMLButtonElement>('#vlm-btn')!
const vlmAutoBtn = document.querySelector<HTMLButtonElement>('#vlm-auto-btn')!
const vlmPrompt = document.querySelector<HTMLInputElement>('#vlm-prompt')!
const vlmStatus = document.querySelector<HTMLParagraphElement>('#vlm-status')!
const vlmResult = document.querySelector<HTMLDivElement>('#vlm-result')!
const apiKeyInput = document.querySelector<HTMLInputElement>('#api-key')!
const apiKeyBtn = document.querySelector<HTMLButtonElement>('#api-key-btn')!
const apiKeyStatus = document.querySelector<HTMLParagraphElement>('#api-key-status')!

// Restore saved API key
const savedKey = localStorage.getItem('openai_api_key')
if (savedKey) {
  apiKeyInput.value = savedKey
  apiKeyStatus.textContent = 'キー保存済み（接続後に自動送信されます）'
}

function setConnectionPhase(phase: ConnectionPillPhase) {
  applyConnectionPillPhase(heroPillEl, phase)
}

function setStatus(text: string) {
  statusEl.textContent = text
  const inferred = inferConnectionPillPhaseFromStatus(text)
  if (inferred) setConnectionPhase(inferred)
}

const actions = createCameraActions(
  setStatus,
  (data, width, height) => {
    // Decode PNG bytes to canvas preview
    const blob = new Blob([new Uint8Array(data)], { type: 'image/png' })
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => {
      imagePreview.width = width
      imagePreview.height = height
      imageCtx.drawImage(img, 0, 0)
      URL.revokeObjectURL(url)
    }
    img.src = url
  },
  {
    onResponse(description, error) {
      vlmBtn.disabled = false
      if (error) {
        vlmStatus.textContent = `エラー: ${error}`
        vlmResult.style.display = 'none'
      } else {
        vlmStatus.textContent = ''
        vlmResult.textContent = description ?? ''
        vlmResult.style.display = 'block'
      }
    },
    onStatus(status) {
      vlmStatus.textContent = status
    },
    onAutoChange(enabled) {
      vlmAutoRunning = enabled
      vlmAutoBtn.textContent = enabled ? '自動分析 停止' : '自動分析 開始'
      vlmAutoBtn.classList.toggle('btn-primary', !enabled)
      vlmAutoBtn.classList.toggle('btn-danger', enabled)
    },
  },
)

setConnectionPhase('idle')

const connector = createAutoConnector({
  connect: actions.connect,
  onConnecting: () => setConnectionPhase('connecting'),
})
connector.bind(connectBtn)

// Relay server connection
relayBtn.addEventListener('click', () => {
  const url = serverUrlInput.value.trim()
  localStorage.setItem('relay_server_url', url)
  actions.connectRelay(url)
})

relayStopBtn.addEventListener('click', () => {
  actions.disconnectRelay()
})

// Settings controls
function sendSettings() {
  actions.sendSettings({
    brightness: parseFloat(brightnessSlider.value),
    dither: ditherCheck.checked,
  })
}

brightnessSlider.addEventListener('input', () => {
  brightnessValue.textContent = brightnessSlider.value
  sendSettings()
})

ditherCheck.addEventListener('change', () => {
  sendSettings()
})

// API key management
apiKeyBtn.addEventListener('click', () => {
  const key = apiKeyInput.value.trim()
  if (!key) return
  localStorage.setItem('openai_api_key', key)
  actions.setApiKey(key)
  apiKeyStatus.textContent = 'キー送信済み'
})

// VLM describe button (single shot)
vlmBtn.addEventListener('click', () => {
  const key = apiKeyInput.value.trim()
  if (key) actions.setApiKey(key)

  vlmBtn.disabled = true
  vlmResult.style.display = 'none'
  actions.requestVLM(vlmPrompt.value.trim() || undefined)
})

// VLM auto toggle
let vlmAutoRunning = false
vlmAutoBtn.addEventListener('click', () => {
  const key = apiKeyInput.value.trim()
  if (key) actions.setApiKey(key)

  vlmAutoRunning = !vlmAutoRunning
  actions.toggleAutoVLM(vlmAutoRunning, vlmPrompt.value.trim() || undefined)
  vlmAutoBtn.textContent = vlmAutoRunning ? '自動分析 停止' : '自動分析 開始'
  vlmAutoBtn.classList.toggle('btn-primary', !vlmAutoRunning)
  vlmAutoBtn.classList.toggle('btn-danger', vlmAutoRunning)
})
