// 阿里云验证码 verify param 铸造 —— CDP 直驱本机 Edge，零外部依赖。
//
// 背景（dj 的 zcode-claim-notes.md 实测）：ZCode 的领取接口把验证码校验排在 plan
// 校验**之前**——不带有效 param 时任何 plan_id（连不存在的）都回 3007。想过领取，
// 必须先铸一个阿里云 verify param。
//
// 为什么不复用 dj 的 zcode-mint-captcha.js：那个脚本 require('playwright-core')，
// 而插件要发给**别人**用，朋友机器上没有 playwright-core。这里用 Node 内置的
// WebSocket + child_process 走 Chrome DevTools Protocol，功能等价、零 npm 依赖。
//
// 两条实测约束（dj 2026-11-19 记录）：
//   · **必须可见窗口**：headless 下阿里云 SDK 直接 sdk-fail（识别无头环境）。
//     所以每次铸造会弹一个 Edge 窗口，拿到 param 后立刻关闭。
//   · **每次新开浏览器进程**：同一页面连续 initAliyunCaptcha 到第 2 次就稳定 fail。
//
// 仅在「领取命中 3007」时调用，不要在每次签到都弹窗。

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
]

// 与 dj 的 zcode-mint-captcha.js / 插件 panel.html 的 CAP_* 常量一致。
// 2026-11-28 之后的正确做法：这三个值必须从 `GET /client/configs` 的 `configs.captcha`
// 动态读（官方 readValidatedRequestVerificationConfig 校验 region/prefix/sceneId 三者
// 都不能空）。这里保留常量作为**兜底**，调用方应优先传动态读到的值。
const DEFAULT_SCENE = "11xygtvd"
const DEFAULT_PREFIX = "no8xfe"
const DEFAULT_REGION = "cn"

function findEdge() {
  for (const p of EDGE_CANDIDATES) if (existsSync(p)) return p
  return undefined
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** 阿里云验证码 SDK 的地址（与页面里原来加载的同一个）。 */
const CAPTCHA_SDK_URL = "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"

/** 进程内缓存：每次签到最多铸几个码，没必要反复下载同一个 226KB 脚本。 */
let sdkCache = ""

/**
 * 由 Node 侧直接下载验证码 SDK（带重试）。
 *
 * 2026-12-18 实测：让 Edge 页面自己 `<script src=o.alicdn.com>` 加载经常
 * `sdk-load-failed`（CDP 抓到 ERR_CONNECTION_RESET / ERR_SSL_BAD_RECORD_MAC_ALERT），
 * 而同一台机器用 Node/curl 直连该 URL 稳定 200。下载到内存后以**内联脚本**注入
 * 页面，就完全绕开了 Edge 的这条网络路径。
 */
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

/**
 * 在本机 Edge 里铸一个阿里云 verify param。
 *
 * @param {{ timeoutMs?: number, origin?: string, sceneId?: string, prefix?: string, region?: string }} [opts]
 *   `sceneId`/`prefix`/`region` 应来自 `client/configs.captcha`（动态读），缺省用内置常量。
 * @returns {Promise<string>} verify param（空串表示没铸到）
 * @throws {Error} 没有 Edge / DevTools 起不来 / SDK 失败
 */
export async function mintCaptchaParam(opts = {}) {
  const edge = findEdge()
  if (!edge) throw new Error("本机没有找到 Microsoft Edge（msedge.exe），无法自动过验证码。请装一个，或去 ZCode 官方客户端手动领取。")

  const timeoutMs = opts.timeoutMs ?? 90_000
  const origin = opts.origin ?? "https://zcode.z.ai/"
  // 落在一个极轻的页面（robots.txt，同源）而不是 chat.z.ai 首页：首页会并发加载
  // 大量资源，实测更容易把到 o.alicdn.com 的连接挤成 ERR_CONNECTION_RESET；
  // 同源的 robots.txt 秒开，document.body/head 立刻可用。
  const landing = /^https?:\/\//i.test(origin) ? `${origin.replace(/\/+$/, "")}/robots.txt` : origin
  // 动态配置优先，空值退回内置常量（官方校验三值皆不可空）
  const sceneId = String(opts.sceneId ?? "").trim() || DEFAULT_SCENE
  const prefix = String(opts.prefix ?? "").trim() || DEFAULT_PREFIX
  const region = String(opts.region ?? "").trim() || DEFAULT_REGION
  const port = 9000 + Math.floor(Math.random() * 1500)
  const profile = join(tmpdir(), `cpa-zcode-captcha-${process.pid}-${Date.now().toString(36)}`)

  // 先在 Node 侧把 SDK 下下来（失败不致命，页面里的 <script> 加载仍是兜底）
  let sdkSource = ""
  try {
    sdkSource = await fetchCaptchaSdk()
  } catch {
    /* 退回页面 <script src> 加载 */
  }

  const proc = spawn(
    edge,
    [
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--disable-blink-features=AutomationControlled",
      `--user-data-dir=${profile}`,
      // 2026-12-18：直接从目标页启动，比 about:blank 再 Page.navigate 稳。
      landing,
    ],
    { stdio: "ignore" },
  )

  let ws
  try {
    // 等 DevTools 就绪（可见窗口启动较慢，给足 20 秒）
    let version
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })
        if (r.ok) {
          version = await r.json()
          break
        }
      } catch {
        /* 还没起来 */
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

    // 落到真实页面再注入 SDK。Edge 已经带 landing 启动，这里只在必要时补一次导航。
    await call("Page.enable").catch(() => {})
    const here = await call("Runtime.evaluate", { expression: "location.href", returnByValue: true }).catch(() => undefined)
    const href = String(here?.result?.value ?? "")
    if (!href.startsWith(origin.replace(/\/+$/, ""))) {
      await call("Page.navigate", { url: landing }).catch(() => {})
    }
    await delay(1200)

    // 与 dj 的 zcode-mint-captcha.js 等价的页面内流程，但改成一个可 await 的表达式。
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
      /* 已关 */
    }
    try {
      proc.kill()
    } catch {
      /* 已退出 */
    }
  }
}

/** 本机能不能铸（只读检查，用于把「不能自动过码」提前告诉用户）。 */
export function captchaAvailable() {
  return Boolean(findEdge())
}
