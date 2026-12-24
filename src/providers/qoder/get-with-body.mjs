import http from "node:http"
import https from "node:https"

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
