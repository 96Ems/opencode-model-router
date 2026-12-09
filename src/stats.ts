import type { Cell } from "./decision.ts"
import type { Category } from "./router.ts"

export interface Usage {
  at: number
  sessionID: string
  cell: Cell
  agent: string
  category?: Category
  input?: number
  cacheRead?: number
  cacheWrite?: number
  output?: number
  reasoning?: number
  cost?: number
  routerCost?: number
  duration?: number
  outcome: "success" | "error" | "interrupted" | "cancelled"
  modelChanged?: boolean
  variantChanged?: boolean
  avoided?: boolean
  estimatedMiss?: number
  reason?: string
  step: boolean
  routed?: boolean
}

export const usageKey = (sessionID: string, id: string) => `usage:${sessionID}:${id}`
export const keyForCell = (cell: Cell) => `${cell.providerID}/${cell.id}#${cell.variant ?? "default"}`

export function aggregate(usage: Usage[], since = 0) {
  const rows = usage.filter((item) => item?.at >= since && item.cell?.id)
  const cells: Record<string, { uses: number; successes: number; errors: number; tokens: number; cache: number; cost: number; priced: number; last: number; agents: string[] }> = {}
  const totals = {
    requests: 0, steps: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
    changes: 0, modelChanges: 0, variantChanges: 0, cost: 0, routerCost: 0, routerObserved: false,
    avoided: 0, estimatedMiss: 0, routedInput: 0, routedCache: 0, routedOutput: 0, routedReasoning: 0,
  }
  const models = new Set<string>()
  const variants = new Set<string>()
  for (const row of rows) {
    if (!row.step) {
      if (row.routerCost !== undefined) {
        totals.routerCost += row.routerCost
        totals.routerObserved = true
      }
      if (row.avoided) {
        totals.avoided++
      }
      continue
    }
    totals.requests++
    totals.steps++
    for (const field of ["input", "cacheRead", "cacheWrite", "output", "reasoning", "cost", "estimatedMiss"] as const) {
      totals[field] += row[field] ?? 0
    }
    if (row.routed) {
      totals.routedInput += row.input ?? 0
      totals.routedCache += row.cacheRead ?? 0
      totals.routedOutput += row.output ?? 0
      totals.routedReasoning += row.reasoning ?? 0
    }
    totals.changes += Number(!!(row.modelChanged || row.variantChanged))
    totals.modelChanges += Number(!!row.modelChanged)
    totals.variantChanges += Number(!!row.variantChanged)
    models.add(`${row.cell.providerID}/${row.cell.id}`)
    variants.add(row.cell.variant ?? "défaut")
    const cell = cells[keyForCell(row.cell)] ??= { uses: 0, successes: 0, errors: 0, tokens: 0, cache: 0, cost: 0, priced: 0, last: 0, agents: [] }
    cell.uses++
    cell.successes += Number(row.outcome === "success")
    cell.errors += Number(row.outcome === "error")
    cell.tokens += (row.input ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0) + (row.output ?? 0) + (row.reasoning ?? 0)
    cell.cache += row.cacheRead ?? 0
    if (row.cost && row.cost > 0) {
      cell.cost += row.cost
      cell.priced++
    }
    cell.last = Math.max(row.at, cell.last)
    if (!cell.agents.includes(row.agent)) {
      cell.agents.push(row.agent)
    }
  }
  const totalInput = totals.input + totals.cacheRead + totals.cacheWrite
  const cohorts = new Map<string, Usage[]>()
  for (const row of rows) {
    if (row.step && row.category) {
      const key = JSON.stringify([keyForCell(row.cell), row.category, row.agent])
      const group = cohorts.get(key) ?? []
      group.push(row)
      cohorts.set(key, group)
    }
  }
  const learned: Record<string, number[]> = {}
  for (const [first, ...rest] of cohorts.values()) {
    const score = observedScore([first, ...rest])
    if (score !== undefined) {
      (learned[keyForCell(first.cell)] ??= []).push(score)
    }
  }
  return {
    ...totals, cacheRate: totalInput ? totals.cacheRead / totalInput : 0,
    models: [...models], variants: [...variants], cells,
    learned: Object.fromEntries(Object.entries(learned).map(([key, scores]) =>
      [key, scores.reduce((sum, score) => sum + score, 0) / scores.length])),
  }
}

export function learnedScore(usage: Usage[], category: Category, agent: string, cell: Cell): number {
  const matching = usage.filter((row) => row.step && row.category === category && row.agent === agent &&
    row.cell?.providerID === cell.providerID && row.cell.id === cell.id && row.cell.variant === cell.variant)
  return observedScore(matching) ?? 0
}

function observedScore(usage: Usage[]): number | undefined {
  const rated = usage.filter((row) => row.outcome === "success" || row.outcome === "error")
  let first = Infinity
  let last = 0
  let successes = 0
  for (const row of rated) {
    first = Math.min(row.at, first)
    last = Math.max(row.at, last)
    successes += Number(row.outcome === "success")
  }
  if (rated.length < 5 || last - first < 86_400_000) {
    return undefined
  }
  return ((successes + 4) / (rated.length + 5) - 0.8) * 0.18
}
