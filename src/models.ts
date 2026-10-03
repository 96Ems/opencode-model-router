import type { ResolvedConfig } from "./config.ts"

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
}

function firstTierCost(m: any): { input: number; output: number } {
  const tiers = Array.isArray(m?.cost) ? m.cost : []
  const t = tiers[0] ?? {}
  return {
    input: Number(t.input ?? 0) || 0,
    output: Number(t.output ?? 0) || 0,
  }
}

/**
 * Build the candidate list from the live model registry, applying
 * allow/deny filters, dropping non-active models, and sorting by price.
 */
export async function collectCandidates(ctx: any, cfg: ResolvedConfig): Promise<Candidate[]> {
  let models: any[] = []
  try {
    const res: any = await ctx.model.list()
    if (Array.isArray(res)) models = res
    else if (Array.isArray(res?.data)) models = res.data
    else if (Array.isArray(res?.models)) models = res.models
    else models = []
  } catch {
    return []
  }

  const allow = new Set(cfg.allowlist)
  const deny = new Set(cfg.denylist)
  const out: Candidate[] = []

  for (const m of models) {
    if (!m) continue
    if (m.enabled === false) continue
    if (m.status && m.status !== "active") continue

    const full = `${m.providerID}/${m.id}`
    if (deny.has(full) || deny.has(String(m.id))) continue
    if (allow.size > 0 && !allow.has(full) && !allow.has(String(m.id))) continue

    const { input, output } = firstTierCost(m)
    const family = typeof m.family === "string" ? m.family : undefined
    const score =
      family && cfg.scoresByFamily[family] !== undefined ? cfg.scoresByFamily[family] : undefined

    out.push({
      providerID: String(m.providerID ?? ""),
      id: String(m.id ?? ""),
      name: String(m.name ?? m.id ?? ""),
      family,
      inputCost: input,
      outputCost: output,
      contextLimit: Number(m.limit?.context ?? 0) || 0,
      tools: m.capabilities?.tools !== false,
      status: String(m.status ?? "active"),
      score,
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
