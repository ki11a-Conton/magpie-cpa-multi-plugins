function mergeModel(userModel, defaultModel, id) {
  const merged = { ...(defaultModel ?? {}), ...(userModel ?? {}) }
  merged.id = id

  if (!merged.apiId) delete merged.apiId

  merged.limit = { ...(defaultModel?.limit ?? {}), ...(userModel?.limit ?? {}) }
  if (!Object.keys(merged.limit).length) delete merged.limit

  if (userModel?.modalities || defaultModel?.modalities) {
    merged.modalities = { ...(defaultModel?.modalities ?? {}), ...(userModel?.modalities ?? {}) }
  }
  return merged
}

export function mergeModels(defaults, user) {

  const out = {}
  const seen = new Set()

  if (Array.isArray(user)) {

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
