// The assembly factory: one plugin in, the host's hook object out.
//
// Every provider in this package is assembled here so the nine hooks always have the
// same shape. `index.mjs` stays a list of named exports and nothing else, which is
// what the host keys on: **every named export ending in `Plugin` is a plugin**.
//
// Three laws the factory enforces (HOOKS · 三条铁律):
//   1. `config.models` always has content — it is the only source of the model list
//      before anyone signs in, so an empty table reads as "installed, 0 models"
//   2. `authorize()` is never wrapped or awaited here — waiting belongs in `callback()`
//   3. `refresh` keeps merge semantics — the caller's patch is merged onto the account,
//      so omitting a field means "unchanged", not "clear it"

import { mergeModels } from "./config.mjs"
import { configToProvider, SDK } from "./models.mjs"

/**
 * @param {{
 *   id: string,
 *   name: string,
 *   api: string,
 *   npm?: string,
 *   icon?: string,
 *   maxConcurrency?: number,
 *   refreshLead?: number,
 *   staticModels: () => Record<string, any>,
 *   methods: () => any[],
 *   refresh?: (auth: any, provider?: any) => Promise<any>,
 *   loader: (getAuth: () => Promise<any>, provider?: any) => Promise<any>,
 *   usage?: (getAuth: () => Promise<any>, provider?: any) => Promise<any>,
 *   checkin?: (getAuth: () => Promise<any>, provider?: any) => Promise<any>,
 *   models?: (provider: any, ctx: { auth?: any }) => Promise<Record<string, any>>,
 *   headers?: (input: any, output: any) => any,
 * }} spec
 */
export function definePlugin(spec) {
  const {
    id,
    name,
    api,
    npm = SDK,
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
  } = spec

  if (!id || typeof id !== "string") throw new Error("definePlugin: id 必填")
  if (!name) throw new Error(`definePlugin(${id}): name 必填`)
  if (!api) throw new Error(`definePlugin(${id}): api 必填`)
  if (typeof staticModels !== "function") throw new Error(`definePlugin(${id}): staticModels 必填`)
  if (typeof methods !== "function") throw new Error(`definePlugin(${id}): methods 必填`)
  if (typeof loader !== "function") throw new Error(`definePlugin(${id}): loader 必填`)

  return async (_input) => {
    /** @type {Record<string, any>} */
    const hooks = {
      // ① provider declaration + the static model table (config shape)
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

      // ②④⑤⑥ auth: login methods, renewal, the request path, quota, check-in
      auth: {
        provider: id,
        ...(icon ? { icon } : {}),
        ...(Number.isFinite(maxConcurrency) ? { maxConcurrency } : {}),
        ...(Number.isFinite(refreshLead) ? { refreshLead } : {}),
        methods: methods(),
        // Not-renewable accounts return undefined: the host reads that as "leave as is".
        refresh: refresh ?? (async () => undefined),
        loader,
        ...(usage ? { usage } : {}),
        ...(checkin ? { checkin } : {}),
      },

      // ⑦ per-account model catalogue (OpenCode Model shape)
      provider: {
        id,
        models:
          models ??
          (async () => configToProvider(staticModels(), { url: api, npm })),
      },
    }

    // ⑧ extra per-request headers
    if (typeof headers === "function") hooks["chat.headers"] = headers
    return hooks
  }
}
