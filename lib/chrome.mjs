// Headless Chrome capture over the DevTools protocol.
//
// `vision_html_screenshot` needs the whole scrollable page for long-page
// references, which the plain `--screenshot` flag cannot produce. This module
// drives the same locally installed Chrome/Chromium binary through CDP so a
// full-page capture keeps the requested viewport width and reports the real
// page height. No network egress is required: the page is a local file URL.

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_SCREENSHOT_PIXELS = 64_000_000
const MAX_WAKE_STEPS = 200
const MAX_WAKE_MS = 20_000

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function chromeArgs(width, height, profile, fullPage) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--no-sandbox',
    '--no-first-run',
    '--disable-extensions',
    `--window-size=${width},${height}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ]
  if (fullPage) {
    // loading="lazy" images below the first viewport never load during a
    // full-page capture; disable lazy loading so the whole page renders.
    args.unshift('--blink-settings=imagesLazyLoadingEnabled=false')
  }
  return args
}

function waitForDevtools(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Chrome did not expose a DevTools endpoint in time'))
    }, timeoutMs)
    const onData = (chunk) => {
      buffer += String(chunk)
      const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) {
        cleanup()
        resolve(match[1])
      }
    }
    const onExit = (code) => {
      cleanup()
      reject(new Error(`Chrome exited before the DevTools endpoint was ready (code ${code})`))
    }
    function cleanup() {
      clearTimeout(timer)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
    }
    child.stderr?.on('data', onData)
    child.on('exit', onExit)
  })
}

class CdpSession {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      if (message.id) {
        const entry = this.pending.get(message.id)
        if (!entry) return
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(message.error.message || 'CDP error'))
        else entry.resolve(message.result)
        return
      }
      if (message.method) {
        for (const listener of this.listeners.get(message.method) || []) listener(message.params)
      }
    })
  }

  static async connect(url, timeoutMs = 15_000) {
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DevTools WebSocket connect timed out')), timeoutMs)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('DevTools WebSocket connection failed'))
      })
    })
    return new CdpSession(socket)
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    this.socket.send(JSON.stringify(payload))
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
  }

  waitFor(method, sessionId, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), timeoutMs)
      const listener = (params) => {
        clearTimeout(timer)
        const list = this.listeners.get(method) || []
        this.listeners.set(
          method,
          list.filter((item) => item !== listener),
        )
        resolve(params)
      }
      this.listeners.set(method, [...(this.listeners.get(method) || []), listener])
    })
  }

  close() {
    try {
      this.socket.close()
    } catch {
      /* already closed */
    }
  }
}

async function evaluate(session, targetSession, expression) {
  const result = await session.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    targetSession,
  )
  if (result?.exceptionDetails) throw new Error(result.exceptionDetails.text || 'page evaluation failed')
  return result?.result?.value
}

/**
 * Render a local HTML file to a PNG.
 * Returns { png: Buffer, pageHeight?: number }.
 */
export async function captureHtmlPage({ chrome, source, width, height, fullPage, timeoutMs = 60_000 }) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'agh-vision-chrome-'))
  const child = spawn(chrome, chromeArgs(width, height, profile, fullPage), {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  })
  let session
  try {
    const endpoint = await waitForDevtools(child, Math.min(20_000, timeoutMs))
    session = await CdpSession.connect(endpoint)
    const { targetId } = await session.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await session.send('Target.attachToTarget', { targetId, flatten: true })
    await session.send('Page.enable', {}, sessionId)
    await session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId)
    const loaded = session.waitFor('Page.loadEventFired', sessionId, 30_000)
    await session.send('Page.navigate', { url: pathToFileURL(path.resolve(source)).href }, sessionId)
    await loaded
    await evaluate(session, sessionId, 'document.fonts ? document.fonts.ready.then(() => true) : true').catch(() => true)

    let pageHeight
    if (fullPage) {
      const measure = () =>
        evaluate(
          session,
          sessionId,
          'Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0, window.innerHeight || 0)',
        )
      const assertSafe = (observed) => {
        if (!Number.isFinite(observed) || observed <= 0 || width * observed > MAX_SCREENSHOT_PIXELS) {
          throw new Error(`vision_html_screenshot: full-page capture exceeds the ${MAX_SCREENSHOT_PIXELS} pixel safety limit`)
        }
      }
      await evaluate(session, sessionId, "document.documentElement.style.scrollBehavior = 'auto'")
      pageHeight = await measure()
      assertSafe(pageHeight)
      const startedAt = Date.now()
      let steps = 0
      for (let y = 0; y < pageHeight; y += height) {
        if (steps >= MAX_WAKE_STEPS || Date.now() - startedAt >= MAX_WAKE_MS) {
          throw new Error(
            `vision_html_screenshot: full-page wake exceeds the ${MAX_WAKE_STEPS}-step / ${MAX_WAKE_MS}ms safety limit`,
          )
        }
        await evaluate(session, sessionId, `window.scrollTo(0, ${y})`)
        steps += 1
        await delay(50)
        pageHeight = Math.max(pageHeight, await measure())
        assertSafe(pageHeight)
      }
      await evaluate(session, sessionId, 'window.scrollTo(0, 0)')
      await delay(150)
    }

    const shot = await session.send(
      'Page.captureScreenshot',
      fullPage
        ? { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: pageHeight, scale: 1 } }
        : { format: 'png', captureBeyondViewport: false },
      sessionId,
    )
    const png = Buffer.from(shot.data, 'base64')
    return fullPage ? { png, pageHeight } : { png }
  } finally {
    session?.close()
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    rmSync(profile, { recursive: true, force: true })
  }
}

