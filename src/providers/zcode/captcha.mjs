import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
]

const DEFAULT_SCENE = "11xygtvd"
const DEFAULT_PREFIX = "no8xfe"
const DEFAULT_REGION = "cn"

function findEdge() {
  for (const p of EDGE_CANDIDATES) if (existsSync(p)) return p
  return undefined
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

const CAPTCHA_SDK_URL = "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"

let sdkCache = ""

async function fetchCaptchaSdk() {
  if (sdkCache) return sdkCache
  let last
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(CAPTCHA_SDK_URL, { headers: { accept: "*/*" }, signal: AbortSignal.timeout(15_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      if (!text || text.length < 1000) throw new Error("内容为空")
      sdkCache = text
      return text
    } catch (err) {
      last = err
      if (i < 2) await delay(500)
    }
  }
  throw new Error(`阿里云验证码 SDK 下载失败：${String(last?.message ?? last)}`)
}

export async function mintCaptchaParam(opts = {}) {
  const edge = findEdge()
  if (!edge) throw new Error("本机没有找到 Microsoft Edge（msedge.exe），无法自动过验证码。请装一个，或去 ZCode 官方客户端手动领取。")

  const timeoutMs = opts.timeoutMs ?? 90_000
  const origin = opts.origin ?? "https://zcode.z.ai/"

  const landing = /^https?:\/\//i.test(origin) ? `${origin.replace(/\/+$/, "")}/robots.txt` : origin

  const sceneId = String(opts.sceneId ?? "").trim() || DEFAULT_SCENE
  const prefix = String(opts.prefix ?? "").trim() || DEFAULT_PREFIX
  const region = String(opts.region ?? "").trim() || DEFAULT_REGION
  const port = 9000 + Math.floor(Math.random() * 1500)
  const profile = join(tmpdir(), `cpa-zcode-captcha-${process.pid}-${Date.now().toString(36)}`)

  let sdkSource = ""
  try {
    sdkSource = await fetchCaptchaSdk()
  } catch {

  }

  const proc = spawn(
    edge,
    [
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--disable-blink-features=AutomationControlled",
      `--user-data-dir=${profile}`,

      landing,
    ],
    { stdio: "ignore" },
  )

  let ws
  try {

    let version
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })
        if (r.ok) {
          version = await r.json()
          break
        }
      } catch {

      }
      await delay(250)
    }
    if (!version) throw new Error("Edge 的 DevTools 端口没起来（可能被安全软件拦了远程调试）")

    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = list.find((t) => t.type === "page")
    if (!page?.webSocketDebuggerUrl) throw new Error("找不到 Edge 的页面 target")

    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = () => reject(new Error("连不上 Edge 的 DevTools WebSocket"))
    })

    let seq = 0
    const pending = new Map()
    ws.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    }
    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })

    await call("Page.enable").catch(() => {})
    const here = await call("Runtime.evaluate", { expression: "location.href", returnByValue: true }).catch(() => undefined)
    const href = String(here?.result?.value ?? "")
    if (!href.startsWith(origin.replace(/\/+$/, ""))) {
      await call("Page.navigate", { url: landing }).catch(() => {})
    }
    await delay(1200)

    const expression = `(async () => {
      // 等页面骨架就绪（直接带 URL 启动时 1.2s 偶尔还没解析出 body）
      for (let i = 0; i < 80; i++) {
        if (document.readyState !== 'loading' && document.body && document.head) break
        await new Promise((r) => setTimeout(r, 100))
      }
      if (!document.body || !document.head) return { param: '', why: 'no-document-body' }
      const scene = ${JSON.stringify(sceneId)}
      const prefix = ${JSON.stringify(prefix)}
      const region = ${JSON.stringify(region)}
      const timeout = ${Number(timeoutMs)}
      const sdkSource = ${JSON.stringify(sdkSource)}
      function loadSdk() {
        return new Promise((resolve, reject) => {
          if (window.initAliyunCaptcha) return resolve(true)
          // 首选：Node 已下载好的 SDK，作为内联脚本注入（不经过 Edge 网络）
          if (sdkSource) {
            try {
              const inline = document.createElement('script')
              inline.textContent = sdkSource
              document.head.appendChild(inline)
              if (window.initAliyunCaptcha) return resolve(true)
            } catch (e) { /* 退回外链加载 */ }
          }
          const s = document.createElement('script')
          s.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'
          s.async = true
          s.onload = () => resolve(true)
          s.onerror = () => reject(new Error('sdk-load-failed'))
          document.head.appendChild(s)
          setTimeout(() => reject(new Error('sdk-load-timeout')), 12000)
        })
      }
      try { await loadSdk() } catch (e) { return { param: '', why: e.message } }
      return await new Promise((resolve) => {
        const seq = Date.now() % 1000000 + Math.floor(Math.random() * 1000)
        const boxId = 'mint-box-' + seq
        const btnId = 'mint-btn-' + seq
        const holder = document.createElement('div')
        holder.innerHTML = '<div id="' + boxId + '"></div><button id="' + btnId + '">go</button>'
        document.body.appendChild(holder)
        let done = false, inst = null
        const fin = (param, why) => {
          if (done) return
          done = true
          try { if (inst && inst.destroy) inst.destroy() } catch (e) {}
          holder.remove()
          resolve({ param: param || '', why: why || '' })
        }
        const wd = setTimeout(() => fin('', 'timeout'), timeout)
        window.initAliyunCaptcha({
          SceneId: scene, mode: 'popup', region, prefix, language: 'cn',
          element: '#' + boxId, button: '#' + btnId,
          captchaLogoImg: '', showErrorTip: false,
          getInstance: function (i) {
            inst = i
            clearTimeout(wd)
            const bb = document.getElementById(btnId)
            if (bb) {
              bb.click()
              setTimeout(() => fin('', 'clicked-no-success'), Math.min(timeout, 60000))
              return
            }
            if (i && typeof i.show === 'function') { i.show(); setTimeout(() => fin('', 'show-no-success'), 60000); return }
            fin('', 'no-trigger')
          },
          success: function (r) {
            clearTimeout(wd)
            const p = (typeof r === 'string') ? r : ((r && r.captchaVerifyParam) || (r && r.verifyParam) || '')
            fin(p, 'ok')
          },
          fail: function () { clearTimeout(wd); fin('', 'sdk-fail') },
        })
      })
    })()`

    const result = await call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: timeoutMs + 15_000,
    })
    const value = result?.result?.value ?? {}
    if (result?.exceptionDetails) {
      throw new Error(`页面内铸码异常：${result.exceptionDetails.text ?? "unknown"}`)
    }
    const param = String(value?.param ?? "")
    if (!param) throw new Error(`验证码铸造失败：${value?.why ?? "unknown"}（需要可见窗口；阿里云可能识别了自动化环境）`)
    return param
  } finally {
    try {
      ws?.close()
    } catch {

    }
    try {
      proc.kill()
    } catch {

    }
  }
}

export function captchaAvailable() {
  return Boolean(findEdge())
}
