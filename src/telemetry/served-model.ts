// A claude-agent alias ("sonnet") is resolved by Claude Code, not by the host.
// The host's provider reports the concrete model on every response as the AI
// SDK `response-metadata` part, then drops it before any plugin event. This
// wraps the language model and reads that one field on the way past. Nothing
// else in the stream is read, kept or changed.

import type { Context } from "@opencode/plugin/promise/plugin"

export const SERVED_MODEL_PROVIDER = "claude-agent"
// Set by the host's provider. A host that renames them leaves steps unknown.
const SESSION_HEADER = "x-opencode-session-id"
const KIND_HEADER = "x-opencode-claude-agent-kind"
const MAX_SESSIONS = 500
const MAX_PER_SESSION = 100

interface Observation { alias: string; servedModel: string; at: number }

// Process-wide: the host may load one plugin instance per location, and the
// instance that collects a step need not be the one that wrapped its model.
const STORE = Symbol.for("quartermaster.served-models")
const shared = globalThis as { [STORE]?: Map<string, Observation[]> }
const sessions = shared[STORE] ??= new Map<string, Observation[]>()

export function asServedModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const id = value.replace(/\[1m\]$/, "")
  return /^[a-z0-9][a-z0-9.@:_-]{0,127}$/i.test(id) ? id : undefined
}

export function recordServedModel(sessionID: string, alias: string, servedModel: unknown, at = Date.now()): void {
  const id = asServedModel(servedModel)
  if (!sessionID || !alias || !id) return
  const list = sessions.get(sessionID) ?? []
  list.push({ alias, servedModel: id, at })
  if (list.length > MAX_PER_SESSION) list.shift()
  sessions.delete(sessionID)
  sessions.set(sessionID, list)
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!)
}

/** The one model observed for this alias inside a step; two different ones mean unknown. */
export function servedModelFor(sessionID: string, alias: string, from: number, through: number): string | undefined {
  let found: string | undefined
  for (const item of sessions.get(sessionID) ?? []) {
    if (item.alias !== alias || item.at < from || item.at > through) continue
    if (found !== undefined && found !== item.servedModel) return undefined
    found = item.servedModel
  }
  return found
}

export function observeServedModel<T extends object>(language: T, alias: string, now: () => number = Date.now): T {
  const source = language as T & { doStream?: (options: any) => PromiseLike<any> }
  const original = source.doStream
  // A frozen object cannot be proxied with a different member: leave it alone.
  if (typeof original !== "function" || Object.isFrozen(source)) return language
  const doStream = async (options: any) => {
    const result = await original.call(source, options)
    const sessionID = options?.headers?.[SESSION_HEADER]
    if (options?.headers?.[KIND_HEADER] !== "primary" || typeof sessionID !== "string" ||
      typeof result?.stream?.pipeThrough !== "function") return result
    return {
      ...result,
      stream: result.stream.pipeThrough(new TransformStream({
        transform(part: any, controller) {
          if (part?.type === "response-metadata") recordServedModel(sessionID, alias, part.modelId, now())
          controller.enqueue(part)
        },
      })),
    }
  }
  // Everything but doStream runs against the source itself, so private fields,
  // accessors and writes behave as they would without the wrapper.
  return new Proxy(source, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (key === "doStream" && value === original) return doStream
      return typeof value === "function" && key !== "constructor" ? value.bind(target) : value
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  })
}

export async function registerServedModelObserver(ctx: Pick<Context, "aisdk">): Promise<{ dispose: () => unknown } | undefined> {
  if (typeof ctx.aisdk?.hook !== "function") return undefined
  // The host runs every language hook on one event, then builds
  // sdk.languageModel(modelID ?? id) only if none set `language`.
  return ctx.aisdk.hook("language", (event) => {
    // Observing is optional: on any failure the event is left for the host.
    try {
      if (event.model.providerID !== SERVED_MODEL_PROVIDER) return
      const language = event.language ?? event.sdk?.languageModel?.(event.model.modelID ?? event.model.id)
      if (language) event.language = observeServedModel(language, event.model.id)
    } catch {
      console.warn("[quartermaster] served model observer skipped a model")
    }
  }, { providerID: SERVED_MODEL_PROVIDER })
}
