// Provider config merge.
//
// The host hands back whatever the user edited in magpie's settings. The plugin's
// job is to *fill the gaps*, never to reset them: a user who narrowed `limit.context`
// or renamed a model must win. Models added in a later version of the plugin get
// appended so they show up without the user touching anything.

/**
 * Merge one model: user fields win, missing fields come from the default.
 * @param {any} userModel
 * @param {any} defaultModel
 * @param {string} id
 */
function mergeModel(userModel, defaultModel, id) {
  const merged = { ...(defaultModel ?? {}), ...(userModel ?? {}) }
  merged.id = id
  // apiId is the upstream identifier; keep whatever the plugin decided unless the
  // user explicitly set one (the host never invents it).
  if (!merged.apiId) delete merged.apiId

  merged.limit = { ...(defaultModel?.limit ?? {}), ...(userModel?.limit ?? {}) }
  if (!Object.keys(merged.limit).length) delete merged.limit

  // `config`-shape models use `modalities` (array) + `tool_call` (underscore).
  if (userModel?.modalities || defaultModel?.modalities) {
    merged.modalities = { ...(defaultModel?.modalities ?? {}), ...(userModel?.modalities ?? {}) }
  }
  return merged
}

/**
 * @param {Record<string, any>} defaults plugin's built-in table (object keyed by slot name)
 * @param {Record<string, any> | any[] | undefined} user what the host has stored
 * @returns {Record<string, any>}
 */
export function mergeModels(defaults, user) {
  /** @type {Record<string, any>} */
  const out = {}
  const seen = new Set()

  if (Array.isArray(user)) {
    // Legacy array form: the index is the slot order. The user's fields still win,
    // but the id has to come from the array so a reordered default table can't
    // silently swap which model the index points at.
    user.forEach((um) => {
      if (!um || typeof um !== "object") return
      const id = String(um.id ?? "")
      if (!id) return
      out[id] = mergeModel(um, defaults[id], id)
      seen.add(id)
    })
  } else if (user && typeof user === "object") {
    for (const [key, um] of Object.entries(user)) {
      if (!um || typeof um !== "object") continue
      const id = String(um.id ?? key)
      out[id] = mergeModel(um, defaults[id], id)
      seen.add(id)
    }
  }

  for (const [id, dm] of Object.entries(defaults ?? {})) {
    if (seen.has(id)) continue
    out[id] = mergeModel(undefined, dm, id)
  }
  return out
}

/** Read the provider block the host passed in, tolerating a missing `provider` map. */
export function providerOf(cfg, id) {
  cfg.provider ??= {}
  return cfg.provider[id]
}
