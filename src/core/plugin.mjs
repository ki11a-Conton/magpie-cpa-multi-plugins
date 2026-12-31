import { mergeModels } from "./config.mjs"
import { configToProvider } from "./models.mjs"

export function definePlugin(spec) {
  const {
    id,
    name,
    api,
    npm = "@ai-sdk/openai-compatible",
    icon,
    maxConcurrency,
    refreshLead,
    staticModels,
    methods,
    refresh,
    loader,
    usage,
    checkin,
    models,
    headers,
    options,
  } = spec

  if (!id || typeof id !== "string") throw new Error("definePlugin: id 必填")
  if (!name) throw new Error(`definePlugin(${id}): name 必填`)
  if (!api) throw new Error(`definePlugin(${id}): api 必填`)
  if (typeof staticModels !== "function") throw new Error(`definePlugin(${id}): staticModels 必填`)
  if (typeof methods !== "function") throw new Error(`definePlugin(${id}): methods 必填`)
  if (typeof loader !== "function") throw new Error(`definePlugin(${id}): loader 必填`)

  return async (_input) => {

    const hooks = {

      config: async (cfg) => {
        cfg.provider ??= {}
        const wanted = staticModels()
        const existing = cfg.provider[id]
        if (!existing) {
          cfg.provider[id] = { name, npm, api, models: wanted }
          return
        }
        existing.name ??= name
        existing.npm ??= npm
        existing.api ??= api
        existing.models = mergeModels(wanted, existing.models)
      },

      auth: {
        provider: id,
        ...(icon ? { icon } : {}),
        ...(Number.isFinite(maxConcurrency) ? { maxConcurrency } : {}),
        ...(Number.isFinite(refreshLead) ? { refreshLead } : {}),
        methods: methods(),

        refresh: refresh ?? (async () => undefined),
        // the loader may read the plugin's options (auth.options) live from
        // the host: magpie.option(provider, key) — passed through here.
        loader: (getAuth) => loader(getAuth, _input),
        ...(Array.isArray(options) ? { options } : {}),
        ...(usage ? { usage } : {}),
        ...(checkin ? { checkin } : {}),
      },

      provider: {
        id,
        models:
          models ??
          (async () => configToProvider(staticModels(), { url: api, npm })),
      },
    }

    if (typeof headers === "function") hooks["chat.headers"] = headers
    return hooks
  }
}
