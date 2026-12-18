// 仅供 Qoder model/list 使用：Go/net/http 允许 GET 携带签名 body，
// Node fetch（undici）则在请求发出前直接抛 TypeError。
// 用 node:http/node:https 保留上游要求的线形，不把这条特殊规则扩散到 core。

import http from "node:http"
import https from "node:https"

/**
 * 发出一个带 body 的 GET，并读完整 JSON 响应。
 * 返回 core/http.req 在本调用方用到的子集：{ status, ok, text, json }。
 *
 * @param {string} rawUrl
 * @param {{ headers?: Record<string, string>, body?: string, timeoutMs?: number }} [opts]
 */
export async function getJsonWithBody(rawUrl, opts = {}) {
  const url = new URL(rawUrl)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Qoder model/list 不支持 ${url.protocol} URL`)
  }

  const body = String(opts.body ?? "")
  const headers = { ...(opts.headers ?? {}) }
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-length")) {
    headers["content-length"] = String(Buffer.byteLength(body, "utf8"))
  }

  const transport = url.protocol === "https:" ? https : http
  const timeoutMs = opts.timeoutMs ?? 15_000

  return await new Promise((resolve, reject) => {
    const request = transport.request(url, { method: "GET", headers }, (response) => {
      /** @type {Buffer[]} */
      const chunks = []
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
      response.on("error", reject)
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let json
        if (text) {
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
        }
        const status = Number(response.statusCode ?? 0)
        resolve({ status, ok: status >= 200 && status < 300, text, json })
      })
    })
    request.on("error", reject)
    if (timeoutMs > 0) {
      request.setTimeout(timeoutMs, () => {
        request.destroy(Object.assign(new Error(`Qoder model/list 请求超时（${timeoutMs}ms）`), { code: "ETIMEDOUT" }))
      })
    }
    request.write(body)
    request.end()
  })
}
