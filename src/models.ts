import type { ResolvedConfig } from "./config.ts"
import type { Context } from "@opencode/plugin/promise/plugin"

export interface Candidate {
  providerID: string
  id: string
  name: string
  family?: string
  inputCost: number
  outputCost: number
  contextLimit: number
  tools: boolean
  status: string
  score?: number
  variants: string[]
}

export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const
export type Effort = (typeof EFFORTS)[number]

export function isCellDenied(cfg: ResolvedConfig, cell: { providerID: string; id: string; variant?: string }): boolean {
  return cfg.denyCells.includes(`${cell.providerID}/${cell.id}#${cell.variant ?? "default"}`)
}

export const MODEL_CANDIDATES = [
  "gpt-5.6-luna",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-sol",
  "gpt-6-astra",
  "gpt-6.2-astra",
]

export function validVariants(model: Candidate): string[] {
  return model.variants.filter((variant) => EFFORTS.includes(variant as Effort))
}

export function nearestVariant(model: Pick<Candidate, "variants">, requested?: string): string | undefined {
  if (requested && model.variants.includes(requested)) {
    return requested
  }
  const target = Math.max(0, EFFORTS.indexOf((requested ?? "none") as Effort))
  return [...EFFORTS].filter((variant) => model.variants.includes(variant))
    .sort((a, b) => Math.abs(EFFORTS.indexOf(a) - target) - Math.abs(EFFORTS.indexOf(b) - target))[0]
}

/**
 * Build the candidate list from the live model registry, applying
 * allow/deny filters, dropping non-active models, and sorting by price.
 */
export async function collectCandidates(ctx: Pick<Context, "model">, cfg: ResolvedConfig): Promise<Candidate[]> {
  let models: Awaited<ReturnType<Context["model"]["list"]>>["data"]
  try {
    models = (await ctx.model.list()).data
  } catch {
    return []
  }

  const allow = new Set(cfg.allowlist)
  const deny = new Set(cfg.denylist)
  const out: Candidate[] = []

  for (const m of models) {
    if (!m) continue
    if (m.providerID !== "openai" || !MODEL_CANDIDATES.includes(String(m.id))) continue
    if (m.enabled === false) continue
    if (m.status && m.status !== "active") continue

    const full = `${m.providerID}/${m.id}`
    if (deny.has(full) || deny.has(String(m.id))) continue
    if (allow.size > 0 && !allow.has(full) && !allow.has(String(m.id))) continue

    const tier = m.cost[0]
    const family = typeof m.family === "string" ? m.family : undefined
    const score =
      family && cfg.scoresByFamily[family] !== undefined ? cfg.scoresByFamily[family] : undefined
    const variants = m.variants.map((variant) => variant.id)
    if (!variants.length && isCellDenied(cfg, { providerID: String(m.providerID), id: String(m.id) })) {
      continue
    }
    const allowed = variants.filter((variant) =>
      !isCellDenied(cfg, { providerID: String(m.providerID), id: String(m.id), variant }))
    if (variants.length && !allowed.length) {
      continue
    }

    out.push({
      providerID: String(m.providerID ?? ""),
      id: String(m.id ?? ""),
      name: String(m.name ?? m.id ?? ""),
      family,
      inputCost: tier?.input ?? 0,
      outputCost: tier?.output ?? 0,
      contextLimit: Number(m.limit?.context ?? 0) || 0,
      tools: m.capabilities?.tools !== false,
      status: String(m.status ?? "active"),
      score,
      variants: allowed,
    })
  }

  out.sort(
    (a, b) =>
      a.outputCost - b.outputCost ||
      a.inputCost - b.inputCost ||
      a.id.localeCompare(b.id),
  )

  return out.slice(0, cfg.maxCandidates)
}

export function capability(id: string): number | undefined {
  const index = MODEL_CANDIDATES.indexOf(id)
  if (index >= 0) {
    return [0.30, 0.39, 0.56, 0.62, 0.68, 0.72, 0.84, 0.92][index]
  }
}
