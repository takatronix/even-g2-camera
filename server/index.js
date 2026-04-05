import express from 'express'
import { createServer } from 'http'
import { createServer as createHttpsServer } from 'https'
import { readFileSync, existsSync } from 'fs'
import { WebSocketServer } from 'ws'
import sharp from 'sharp'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))

const PORT = process.env.PORT || 3030
const HTTPS_PORT = process.env.HTTPS_PORT || 3031
const IMAGE_WIDTH = 200
const IMAGE_HEIGHT = 100
const GRAY4_LEVELS = 16
let openaiApiKey = process.env.OPENAI_API_KEY || ''

// Store latest camera frame for VLM analysis
let latestFrameBase64 = null

// Continuous VLM loop state
let vlmAutoEnabled = false
let vlmRunning = false
let vlmPrompt = 'この画像に何が写っていますか？日本語で簡潔に説明してください。'

// Processing settings (can be updated via viewer messages)
let settings = {
  brightness: 0.4,  // 0.0-1.0, scale pixel values down to combat micro-LED white blowout
  dither: true,      // Floyd-Steinberg dithering to 16 levels
}

const app = express()
app.use(express.static(join(__dirname, 'public')))

const server = createServer(app)
const wss = new WebSocketServer({ server })

const clients = { cameras: new Set(), viewers: new Set() }

// Floyd-Steinberg dithering to 4-bit (16 levels)
function ditherGray4(pixels, width, height) {
  const buf = Float32Array.from(pixels)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const old = buf[i]
      // Quantize to 16 levels: 0,17,34,...,255
      const q = Math.round(old / 255 * (GRAY4_LEVELS - 1)) * (255 / (GRAY4_LEVELS - 1))
      buf[i] = q
      const err = old - q
      // Distribute error to neighbors
      if (x + 1 < width)                   buf[i + 1]         += err * 7 / 16
      if (y + 1 < height && x > 0)         buf[(y+1)*width + x-1] += err * 3 / 16
      if (y + 1 < height)                  buf[(y+1)*width + x]   += err * 5 / 16
      if (y + 1 < height && x + 1 < width) buf[(y+1)*width + x+1] += err * 1 / 16
    }
  }
  // Clamp to 0-255
  const out = Buffer.alloc(buf.length)
  for (let i = 0; i < buf.length; i++) {
    out[i] = Math.max(0, Math.min(255, Math.round(buf[i])))
  }
  return out
}

async function frameToPng(jpegBuffer) {
  const { data, info } = await sharp(jpegBuffer)
    .resize(IMAGE_WIDTH, IMAGE_HEIGHT, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true })

  // Apply brightness scaling to combat micro-LED white blowout
  const scaled = Buffer.alloc(data.length)
  const b = settings.brightness
  for (let i = 0; i < data.length; i++) {
    scaled[i] = Math.round(data[i] * b)
  }

  let pixels = scaled
  if (settings.dither) {
    pixels = ditherGray4(scaled, info.width, info.height)
  }

  // Re-encode as PNG
  const pngBuffer = await sharp(pixels, {
    raw: { width: info.width, height: info.height, channels: 1 },
  }).png().toBuffer()

  return { data: Array.from(new Uint8Array(pngBuffer)), width: info.width, height: info.height }
}

function broadcast(message) {
  const json = JSON.stringify(message)
  for (const ws of clients.viewers) {
    if (ws.readyState === 1) ws.send(json)
  }
}

function handleSettings(raw) {
  try {
    const msg = JSON.parse(raw.toString())
    if (msg.type === 'settings') {
      if (msg.brightness != null) settings.brightness = Math.max(0.1, Math.min(1.0, Number(msg.brightness)))
      if (msg.dither != null) settings.dither = Boolean(msg.dither)
      console.log(`Settings updated: brightness=${settings.brightness}, dither=${settings.dither}`)
      broadcast({ type: 'settings', ...settings })
      return true
    }
    if (msg.type === 'vlm_request') {
      runVLMOnce(msg.prompt)
      return true
    }
    if (msg.type === 'vlm_auto_toggle') {
      if (msg.enabled) {
        if (msg.prompt) vlmPrompt = msg.prompt
        startVLMLoop()
      } else {
        stopVLMLoop()
      }
      return true
    }
    if (msg.type === 'vlm_prompt_update') {
      if (msg.prompt) vlmPrompt = msg.prompt
      console.log(`VLM prompt updated: ${vlmPrompt}`)
      return true
    }
    if (msg.type === 'set_api_key') {
      if (msg.key) {
        openaiApiKey = msg.key
        console.log('OpenAI API key updated via UI')
        broadcast({ type: 'api_key_status', set: true })
      }
      return true
    }
    return false
  } catch { return false }
}

async function runVLMOnce(prompt) {
  if (!latestFrameBase64) {
    broadcast({ type: 'vlm_response', error: 'カメラフレームがまだありません' })
    return
  }
  broadcast({ type: 'vlm_status', status: '分析中...' })

  const result = await analyzeWithVLM(latestFrameBase64, prompt)

  if (result.error) {
    console.error('VLM error:', result.error)
    broadcast({ type: 'vlm_response', error: result.error })
  } else {
    console.log('VLM result:', result.description)
    broadcast({ type: 'vlm_response', description: result.description })
  }
}

// Continuous VLM loop: finish one → wait a beat → start next
async function vlmLoop() {
  if (vlmRunning) return
  vlmRunning = true
  console.log('VLM loop running...')
  while (vlmAutoEnabled) {
    if (!latestFrameBase64 || !openaiApiKey) {
      // Wait for frame/key to become available
      await new Promise(r => setTimeout(r, 1000))
      continue
    }
    try {
      await runVLMOnce(vlmPrompt)
    } catch (err) {
      console.error('VLM loop error:', err.message)
    }
    // Small pause to avoid hammering the API
    await new Promise(r => setTimeout(r, 500))
  }
  vlmRunning = false
  broadcast({ type: 'vlm_auto', enabled: false })
  console.log('VLM loop stopped')
}

function startVLMLoop() {
  vlmAutoEnabled = true
  broadcast({ type: 'vlm_auto', enabled: true })
  console.log('VLM auto loop started')
  // Fire and forget - runs in background
  vlmLoop().catch(err => console.error('VLM loop crashed:', err))
}

function stopVLMLoop() {
  vlmAutoEnabled = false
  console.log('VLM auto loop stopping...')
}

async function analyzeWithVLM(base64Image, prompt) {
  if (!openaiApiKey) {
    return { error: 'OpenAI APIキーが設定されていません。UIから入力してください。' }
  }
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        max_tokens: 300,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt || 'この画像に何が写っていますか？日本語で簡潔に説明してください。' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Image}` } },
          ],
        }],
      }),
    })
    const data = await res.json()
    if (data.error) return { error: data.error.message }
    return { description: data.choices[0].message.content }
  } catch (err) {
    return { error: err.message }
  }
}

async function handleCameraFrame(raw) {
  const msg = JSON.parse(raw.toString())
  if (msg.type !== 'frame' || !msg.data) return

  const base64 = msg.data.replace(/^data:image\/\w+;base64,/, '')
  latestFrameBase64 = base64
  const jpegBuffer = Buffer.from(base64, 'base64')
  const image = await frameToPng(jpegBuffer)

  broadcast({
    type: 'frame',
    image: { data: image.data, width: image.width, height: image.height },
    timestamp: Date.now(),
  })
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const role = url.searchParams.get('role') || 'viewer'

  if (role === 'camera') {
    clients.cameras.add(ws)
    console.log(`Camera connected (total: ${clients.cameras.size})`)
  } else {
    clients.viewers.add(ws)
    console.log(`Viewer connected (total: ${clients.viewers.size})`)
  }

  ws.on('message', async (raw) => {
    if (role === 'camera') {
      try { await handleCameraFrame(raw) } catch (err) {
        console.error('Frame processing error:', err.message)
      }
    } else {
      handleSettings(raw)
    }
  })

  ws.on('close', () => {
    clients.cameras.delete(ws)
    clients.viewers.delete(ws)
  })
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Camera relay server (HTTP) running on http://0.0.0.0:${PORT}`)
})

// HTTPS server for iPhone camera access
const certPath = join(__dirname, 'cert.pem')
const keyPath = join(__dirname, 'key.pem')

if (existsSync(certPath) && existsSync(keyPath)) {
  const httpsServer = createHttpsServer({
    cert: readFileSync(certPath),
    key: readFileSync(keyPath),
  }, app)

  const wssSecure = new WebSocketServer({ server: httpsServer })
  wssSecure.on('connection', (ws, req) => {
    const url = new URL(req.url, `https://${req.headers.host}`)
    const role = url.searchParams.get('role') || 'viewer'

    if (role === 'camera') {
      clients.cameras.add(ws)
      console.log(`[HTTPS] Camera connected (total: ${clients.cameras.size})`)
    } else {
      clients.viewers.add(ws)
      console.log(`[HTTPS] Viewer connected (total: ${clients.viewers.size})`)
    }

    ws.on('message', async (raw) => {
      if (role === 'camera') {
        try { await handleCameraFrame(raw) } catch (err) {
          console.error('Frame processing error:', err.message)
        }
      } else {
        handleSettings(raw)
      }
    })

    ws.on('close', () => {
      clients.cameras.delete(ws)
      clients.viewers.delete(ws)
    })
  })

  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log(`Camera relay server (HTTPS) running on https://0.0.0.0:${HTTPS_PORT}`)
    console.log(`  iPhone camera page: https://<your-ip>:${HTTPS_PORT}/camera.html`)
  })
} else {
  console.log('No SSL certs found. Run: openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes')
}
