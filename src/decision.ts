import type { ResolvedConfig } from "./config.ts"
import { capability, EFFORTS, isCellDenied, nearestVariant, validVariants, type Candidate, type Effort } from "./models.ts"
import type { Task, Direction } from "./router.ts"
import { learnedScore, type Usage } from "./stats.ts"

export interface Cell {
  providerID: string
  id: string
  variant?: string
}

export interface Decision {
  providerID: "openai"
  modelID: string
  variant: string | null
  reason: string
  turns: number
  confidence: number
}

export function sameCell(a?: Cell, b?: Cell): boolean {
  return !!a && !!b && a.providerID === b.providerID && a.id === b.id && a.variant === b.variant
}

export function cellLabel(cell?: Cell): string {
  if (!cell?.id) {
    return "—"
  }
  return `${cell.id}#${cell.variant ?? "défaut"}`
}

interface Selection {
  candidates: Candidate[]
  task: Task
  current: Cell
  parent?: Cell
  previousTask?: Task
  agent: string
  usage: Usage[]
  contextTokens: number
  cacheRead: number
  recentChanges: number
  toolSeries?: boolean
  direction?: Direction
  variant?: string
}

export function withinParent(model: Candidate, parent: Cell | undefined, cfg: ResolvedConfig): boolean {
  if (!parent) {
    return true
  }
  if (parent.providerID !== model.providerID) {
    return false
  }
  const ceiling = capability(parent.id)
  return cfg.allowAboveParent || parent.id === model.id || (ceiling !== undefined && capability(model.id)! <= ceiling)
}

export function selectCell(input: Selection, cfg: ResolvedConfig) {
  const { task, current, parent } = input
  const taskDifficulty = task.phase === "implementation" ? Math.min(task.difficulty, 0.65) : task.difficulty
  const goal = Math.max(0.25, Math.min(1, taskDifficulty + (input.direction === "up" ? 0.18 : input.direction === "down" ? -0.18 : 0)))
  const deepDesign = task.category === "architecture" && task.phase === "plan" &&
    task.difficulty >= 0.8 && task.confidence >= 0.65
  let effortTarget = 0
  if (task.phase === "implementation" && task.category !== "debug") {
    effortTarget = 2
  } else if (deepDesign) {
    effortTarget = 4
  } else if (goal >= 0.69) {
    effortTarget = 3
  } else if (goal >= 0.42) {
    effortTarget = 2
  } else if (task.category === "recherche") {
    effortTarget = 1
  }
  const eligible = input.candidates.filter((model) => {
    if (model.providerID !== current.providerID || (task.tools && !model.tools)) {
      return false
    }
    if (task.phase === "implementation" && (capability(model.id) ?? 1) > (capability("gpt-6.2-sol") ?? 0)) {
      return false
    }
    if (model.contextLimit && input.contextTokens > model.contextLimit) {
      return false
    }
    return withinParent(model, parent, cfg)
  })
  const sameTask = input.previousTask?.category === task.category &&
    Math.abs(input.previousTask.difficulty - task.difficulty) < 0.12
  const significant = !!input.previousTask && goal - input.previousTask.difficulty >= 0.25
  const scored = eligible.flatMap((model) => {
    const variants: (string | undefined)[] = validVariants(model)
    if (!variants.length || (current.id === model.id && current.variant === undefined)) {
      variants.push(undefined)
    }
    if (input.variant) {
      variants.splice(0, variants.length, nearestVariant(model, input.variant))
    }
    return variants.filter((variant) =>
      !isCellDenied(cfg, { providerID: model.providerID, id: model.id, variant }) &&
      (deepDesign || input.variant || (variant !== "xhigh" && variant !== "max")) &&
      (task.phase !== "implementation" || task.category === "debug" ||
        EFFORTS.indexOf(variant as Effort) <= EFFORTS.indexOf("medium"))).map((variant) => {
      const cell = { providerID: model.providerID, id: model.id, variant }
      let level = Math.max(0, EFFORTS.indexOf(variant as Effort))
      if (variant === undefined && validVariants(model).length) {
        level = 1
      }
      const capacity = model.score ?? capability(model.id) ?? 0.5
      const quality = capacity + level * 0.035
      const price = (model.inputCost + 2 * model.outputCost) / (25 + model.inputCost + 2 * model.outputCost)
      const cache = Math.min(1, input.cacheRead / 20_000 + input.contextTokens / 120_000)
      let changePenalty = 0
      if (!sameCell(cell, current) && input.previousTask && !input.variant) {
        changePenalty = (0.015 + cfg.cacheSwitchPenalty * cache + input.recentChanges * 0.025) *
          (cell.id === current.id ? 0.55 : 1)
        if (input.toolSeries) {
          changePenalty += 0.12
        }
        if (significant) {
          changePenalty *= 0.2
        }
      }
      const learned = learnedScore(input.usage, task.category, input.agent, cell)
      const base = Math.min(0, quality - goal) * 2.8 - Math.abs(level - effortTarget) * 0.046
        - capacity * 0.22 - level * 0.013 - price * 0.15 + learned
      return { cell, score: base - changePenalty, base }
    })
  }).sort((a, b) => b.score - a.score)
  let winner = scored[0]
  const incumbent = scored.find(({ cell }) => sameCell(cell, current))
  if (!input.variant && incumbent && !input.direction && (sameTask || task.confidence < 0.65)) {
    winner = incumbent
  }
  if (!winner) {
    return undefined
  }
  let reason: string = task.category
  if (task.phase === "plan") {
    reason += " · planification"
  } else if (task.phase === "implementation") {
    reason += " · mise en œuvre"
  }
  if (sameCell(winner.cell, current) && input.previousTask) {
    reason += " · cache conservé"
  } else if (task.difficulty >= 0.8) {
    reason += " · difficulté élevée"
  }
  return {
    cell: winner.cell,
    kept: !!incumbent && winner === incumbent && scored.some(({ cell, base }) => cell.id !== current.id && base > incumbent.base),
    decision: {
      providerID: "openai",
      modelID: winner.cell.id,
      variant: winner.cell.variant ?? null,
      reason,
      turns: Math.max(cfg.minBudget, Math.min(cfg.maxBudget, task.turns)),
      confidence: task.confidence,
    } satisfies Decision,
  }
}
