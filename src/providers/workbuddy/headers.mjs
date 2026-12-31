import { CLIENT_UA, OFFICIAL_CHAT_UA, REALMS, V3_CONFIG_CLI_UA, WB_APP_VERSION, normalizeRegion, platformOf, regionOf } from "./context.mjs"
import { growthClientToken, officialMessageID, randomHex, randomUUID } from "./util.mjs"

export function loginHeaders(region) {
  const realm = REALMS[normalizeRegion(region)]

  const h = {
    "content-type": "application/json",
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    origin: realm.origin,
    referer: `${realm.origin}/`,
    "user-agent": CLIENT_UA,
  }

  if (normalizeRegion(region) === "intl") {
    delete h["x-requested-with"]
    Object.assign(h, {
      "x-ide-type": "IDE",
      "x-ide-name": "CodeBuddy",
      "x-ide-version": "1.100.0",
      "x-product-version": "1.100.0",
    })
  }
  return h
}

export function chatHeaders(auth, opts = {}) {
  const region = regionOf(auth)
  const realm = REALMS[region]
  const meta = auth?.metadata ?? {}
  const platform = platformOf(auth)

  const h = {
    "content-type": "application/json",
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    origin: realm.origin,
    referer: `${realm.origin}/`,
    "user-agent": CLIENT_UA,
    "x-product": "SaaS",
  }

  if (platform === "ide") {
    Object.assign(h, {
      "x-ide-type": "CodeBuddyIDE",
      "x-ide-name": "CodeBuddyIDE",
      "x-ide-version": "4.9.7",
      "x-product-version": "4.9.7",
    })
  }

  if (region === "intl") {
    delete h["x-requested-with"]
    Object.assign(h, {
      "x-ide-type": "IDE",
      "x-ide-name": "CodeBuddy",
      "x-ide-version": "1.100.0",
      "x-product-version": "1.100.0",
    })
  }

  if (!h["x-ide-name"]) {
    Object.assign(h, {
      "x-ide-name": "WorkBuddy",
      "x-ide-type": "WorkBuddy",
      "x-ide-version": WB_APP_VERSION,
    })
  }

  const conv = opts?.conversation
  h["x-conversation-id"] = conv?.conversationId || growthClientToken()
  h["x-conversation-request-id"] = conv?.requestId || growthClientToken()
  const messageID = conv?.messageId || (region === "cn" ? officialMessageID() : growthClientToken())
  h["x-conversation-message-id"] = messageID
  h["x-request-id"] = messageID

  if (!h["user-agent"] || h["user-agent"] === CLIENT_UA) {
    h["user-agent"] = OFFICIAL_CHAT_UA
  }
  if (!h["x-private-data"]) h["x-private-data"] = "true"
  if (!h["x-codebuddy-request"]) h["x-codebuddy-request"] = "1"
  if (!h["x-agent-intent"]) h["x-agent-intent"] = "craft"
  if (!h["x-agent-purpose"]) h["x-agent-purpose"] = "conversation"

  if (!h["x-agent-runtime"]) h["x-agent-runtime"] = "other"
  if (!h["x-agent-type"]) h["x-agent-type"] = "main"
  if (!h["x-agent-core"]) h["x-agent-core"] = "agent-cli"
  if (!h["x-client-version"]) h["x-client-version"] = WB_APP_VERSION
  if (!h["x-client-platform"]) h["x-client-platform"] = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
  if (!h["x-client-product"]) h["x-client-product"] = "WorkBuddy"
  if (!("x-feature-module" in h)) h["x-feature-module"] = ""

  if (!h["acp-connection-id"]) h["acp-connection-id"] = randomUUID()

  if (!h["traceparent"]) {
    const tid = randomHex(16)
    const span = randomHex(8)
    const parent = randomHex(8)
    h["traceparent"] = `00-${tid}-${span}-01`
    h["b3"] = `${tid}-${span}-1-${parent}`
    h["x-b3-traceid"] = tid
    h["x-b3-parentspanid"] = parent
    h["x-b3-spanid"] = span
    h["x-b3-sampled"] = "1"
    if (!h["x-trace-id"]) h["x-trace-id"] = tid
  }

  const access = String(auth?.access ?? auth?.key ?? "")
  if (access) h.authorization = `Bearer ${access}`
  else h["x-no-authorization"] = "1"

  const uid = String(meta.uid ?? "")
  if (uid) h["x-user-id"] = uid
  else h["x-no-user-id"] = "1"

  const ent = String(meta.enterpriseId ?? "")
  if (ent) h["x-enterprise-id"] = ent
  else h["x-no-enterprise-id"] = "1"

  const domain = String(meta.domain ?? "")
  if (domain) h["x-domain"] = domain
  else h["x-no-department-info"] = "1"

  if (ent) h["x-tenant-id"] = ent
  else h["x-no-tenant-id"] = "1"

  return h
}

export function billingHeaders(auth) {
  const meta = auth?.metadata ?? {}

  const h = {
    authorization: `Bearer ${String(auth?.access ?? auth?.key ?? "")}`,
    accept: "application/json",
    "content-type": "application/json",

    "user-agent": `WorkBuddy/${WB_APP_VERSION}`,
    "x-product": "SaaS",
    "x-ide-type": "WorkBuddy",
  }
  const uid = String(meta.uid ?? "")
  if (uid) h["x-user-id"] = uid
  const ent = String(meta.enterpriseId ?? "")
  if (ent) {
    h["x-enterprise-id"] = ent
    h["x-tenant-id"] = ent
  }
  const domain = String(meta.domain ?? "")
  if (domain) h["x-domain"] = domain
  return h
}

export function v3ConfigHeaders(auth, ua) {
  const region = regionOf(auth)
  const meta = auth?.metadata ?? {}
  const userAgent = ua || ""

  if (userAgent === OFFICIAL_CHAT_UA) {
    const h = {
      authorization: `Bearer ${String(auth?.access ?? auth?.key ?? "")}`,
      accept: "application/json, text/plain, */*",
      "x-product": "SaaS",
      "x-requested-with": "XMLHttpRequest",
      "user-agent": userAgent,
      "x-request-id": region === "cn" ? officialMessageID() : growthClientToken(),
      "x-domain": REALMS[region].domain,
      "x-client-version": WB_APP_VERSION,
      "x-client-platform": process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      "x-client-product": "WorkBuddy",
      "x-ide-version": WB_APP_VERSION,
      "x-product-version": WB_APP_VERSION,
    }
    const uid = String(meta.uid ?? "")
    if (uid) h["x-user-id"] = uid
    return h
  }

  const h = {
    authorization: `Bearer ${String(auth?.access ?? auth?.key ?? "")}`,
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    "x-domain": REALMS[region].domain,
    "x-product": "SaaS",
    "user-agent": userAgent,
    "x-codebuddy-request": "1",
  }
  if (userAgent === V3_CONFIG_CLI_UA) {
    Object.assign(h, { "x-ide-type": "CLI", "x-ide-name": "CLI", "x-ide-version": "2.63.2" })
  }
  const uid = String(meta.uid ?? "")
  if (uid) h["x-user-id"] = uid
  return h
}
