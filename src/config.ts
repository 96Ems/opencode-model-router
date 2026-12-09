import { homedir } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import type { LogLevel } from "./logger.ts"

export interface LoggingOptions {
  enabled?: boolean
  file?: string
  level?: LogLevel
}

export interface ModelRouterOptions {
  enabled?: boolean
  /** Decide and log without ever switching the model. */
  dryRun?: boolean
  logging?: LoggingOptions
  /** Model used for the routing decision (an intermediate, cheap model). */
  router?: { providerID?: string; id?: string }
  defaultBudget?: number
  minBudget?: number
  maxBudget?: number
  /** Restrict routing to these agent ids (empty = all). */
  routeAgents?: string[]
  respectUserOverride?: boolean
  rearmOnNewPrompt?: boolean
  includeRerouteTool?: boolean
  /** Optional quality estimate per model family, 0..1. */
  scoresByFamily?: Record<string, number>
  allowlist?: string[]
  denylist?: string[]
  /** Automatic routing exclusions: provider/model#variant (or model#variant). */
  denyCells?: string[]
  maxCandidates?: number
  referenceModel?: string
  cacheSwitchPenalty?: number
  allowAboveParent?: boolean
}

export interface ResolvedConfig {
  enabled: boolean
  dryRun: boolean
  logging: { enabled: boolean; file: string; level: LogLevel }
  router?: { providerID: string; id: string }
  defaultBudget: number
  minBudget: number
  maxBudget: number
  routeAgents?: string[]
  respectUserOverride: boolean
  rearmOnNewPrompt: boolean
  includeRerouteTool: boolean
  scoresByFamily: Record<string, number>
  allowlist: string[]
  denylist: string[]
  denyCells: string[]
  maxCandidates: number
  referenceModel: string
  cacheSwitchPenalty: number
  allowAboveParent: boolean
}

function envBool(name: string): boolean | undefined {
  const v = process.env[name]
  if (v === undefined || v === "") return undefined
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes"
}

function clampInt(n: number, min: number, max: number): number {
  const v = Math.floor(Number(n))
  if (!Number.isFinite(v)) return min
  return Math.max(min, Math.min(max, v))
}

export function defaultLogFile(): string {
  return (
    process.env.MODEL_ROUTER_LOG ||
    join(homedir(), ".cache", "opencode-model-router", "model-router.log")
  )
}

export function defaultConfigFile(): string {
  return (
    process.env.MODEL_ROUTER_CONFIG ||
    join(homedir(), ".config", "opencode", "model-router.json")
  )
}

/**
 * Optional file-based configuration, merged under the plugin options.
 * Lets a global (string-form) plugin install be configured without
 * OpenCode options support for local directories.
 */
export function loadFileConfig(): ModelRouterOptions {
  try {
    const parsed = JSON.parse(readFileSync(defaultConfigFile(), "utf8"))
    return parsed && typeof parsed === "object" ? (parsed as ModelRouterOptions) : {}
  } catch {
    return {}
  }
}

export function resolveConfig(raw: ModelRouterOptions): ResolvedConfig {
  const file = loadFileConfig()
  const opts = raw ?? {}
  const r: ModelRouterOptions = {
    ...file,
    ...opts,
    router: { ...(file.router ?? {}), ...(opts.router ?? {}) },
    logging: { ...(file.logging ?? {}), ...(opts.logging ?? {}) },
    scoresByFamily: { ...(file.scoresByFamily ?? {}), ...(opts.scoresByFamily ?? {}) },
  }
  const log = r.logging ?? {}

  const routerEnv = process.env.MODEL_ROUTER_ROUTER ?? "" // "provider/model"
  let router: ResolvedConfig["router"]
  if (r.router?.id) {
    router = { providerID: r.router.providerID ?? "openai", id: r.router.id }
  }
  if (routerEnv.includes("/")) {
    const [providerID, ...rest] = routerEnv.split("/")
    router = { providerID, id: rest.join("/") }
  }

  const minBudget = clampInt(r.minBudget ?? 3, 1, 50)
  const maxBudget = clampInt(r.maxBudget ?? 8, minBudget, 50)
  return {
    enabled: r.enabled ?? envBool("MODEL_ROUTER_ENABLED") ?? true,
    dryRun: r.dryRun ?? envBool("MODEL_ROUTER_DRYRUN") ?? false,
    logging: {
      enabled: log.enabled ?? envBool("MODEL_ROUTER_LOGGING") ?? true,
      file: log.file ?? defaultLogFile(),
      level: log.level ?? (process.env.MODEL_ROUTER_LOG_LEVEL as LogLevel) ?? "debug",
    },
    router,
    defaultBudget: clampInt(r.defaultBudget ?? 2, minBudget, maxBudget),
    minBudget,
    maxBudget,
    routeAgents: r.routeAgents,
    respectUserOverride: r.respectUserOverride ?? true,
    rearmOnNewPrompt: r.rearmOnNewPrompt ?? false,
    includeRerouteTool: r.includeRerouteTool ?? true,
    scoresByFamily: r.scoresByFamily ?? {},
    allowlist: r.allowlist ?? [],
    denylist: r.denylist ?? [],
    denyCells: (r.denyCells ?? []).map((key) => {
      if (key.includes("/")) {
        return key
      }
      return `openai/${key}`
    }),
    maxCandidates: clampInt(r.maxCandidates ?? 40, 1, 200),
    referenceModel: r.referenceModel ?? "openai/gpt-6.2-sol",
    cacheSwitchPenalty: Math.max(0, Math.min(1, Number(r.cacheSwitchPenalty ?? 0.18) || 0)),
    allowAboveParent: r.allowAboveParent === true,
  }
}
