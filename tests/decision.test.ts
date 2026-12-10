import { expect, test } from "bun:test"
import { resolveConfig } from "../src/config.ts"
import { selectCell } from "../src/decision.ts"
import type { Candidate } from "../src/models.ts"
import { classifyLocally } from "../src/router.ts"

const cfg = resolveConfig({ minBudget: 3, maxBudget: 8 })
const candidate = (id: string, variants: string[]): Candidate => ({
  providerID: "openai", id, name: id, variants, inputCost: 0, outputCost: 0,
  tools: true, status: "active", contextLimit: 100000,
})
const luna = candidate("gpt-5.6-luna", ["none", "low"])
const sol = candidate("gpt-6.1-sol", ["low", "medium", "high"])
const astra = candidate("gpt-6.2-astra", ["low", "medium", "high", "xhigh"])
const task = (text: string) => classifyLocally(text, "", "general", cfg)
const input = {
  candidates: [luna, sol, astra], current: { providerID: "openai", id: sol.id, variant: "medium" },
  agent: "general", usage: [], contextTokens: 0, cacheRead: 0, recentChanges: 0,
  task: task("Quelle est la capitale du Japon ?"),
}

test("simple question chooses a light model and low effort", () => {
  expect(selectCell(input, cfg)?.decision).toMatchObject({ modelID: luna.id, variant: "none", turns: 3 })
})

test("complex refactor implementation chooses a capped model at medium effort", () => {
  const result = selectCell({ ...input, task: task("Refactor architecture multi-fichiers complexe") }, cfg)
  expect(result?.decision.modelID).not.toBe(astra.id)
  expect(result?.decision).toMatchObject({ modelID: sol.id, variant: "medium", turns: 3 })
})

test("editing a planning feature is implementation, not architecture planning", () => {
  const prompt = "des modification a faire, je veux pouvoir ordonner un planning. la section admin user dois être un tableau. On doit pouvoir ajouter des coprésentateur en option. Un admin doit pouvoir réserver un créneau au nom de quelqu'un d'autre"
  const classified = task(prompt)
  expect(classified.phase).toBe("implementation")
  expect(selectCell({ ...input, task: classified }, cfg)?.decision).toMatchObject({
    modelID: sol.id, variant: "medium", turns: 3,
  })
})

test("architecture planning can use high effort, but implementation is not planning", () => {
  const planning = selectCell({ ...input, task: task("Conçois l’architecture et compare les trade-offs") }, cfg)
  const implementation = selectCell({ ...input, task: task("Implémente cette architecture dans plusieurs fichiers") }, cfg)
  expect(planning?.decision).toMatchObject({ variant: "xhigh", turns: 8 })
  expect(implementation?.decision).toMatchObject({ modelID: sol.id, variant: "medium" })
  expect(implementation?.decision.turns).toBe(3)
})

test("non-architecture planning cannot use xhigh, while real design can", () => {
  const analysis = { ...task("debug complexe"), phase: "plan" as const, difficulty: 0.9 }
  expect(selectCell({ ...input, candidates: [astra], task: analysis }, cfg)?.decision.variant).not.toBe("xhigh")
  expect(selectCell({ ...input, task: task("Conçois l’architecture et compare les trade-offs") }, cfg)?.decision.variant).toBe("xhigh")
})

test("refactor implementation never selects Astra and prefers a cheaper capable cell", () => {
  const result = selectCell({
    ...input,
    task: task("Refactor architecture multi-fichiers complexe"),
  }, cfg)
  expect(result?.decision).toMatchObject({ modelID: sol.id, variant: "medium", turns: 3 })
})

test("the same custom agent gets different cells on independent tasks", () => {
  const child = { ...input, agent: "custom", parent: astra }
  const search = selectCell({ ...child, task: task("Cherche la définition") }, cfg)
  const implementation = selectCell({ ...child, task: task("Implémente le module") }, cfg)
  expect(search?.cell.id).toBe(luna.id)
  expect(implementation?.cell.id).toBe(sol.id)
})

test("a child cannot exceed the parent unless configured", () => {
  const child = { ...input, parent: sol, task: task("Conçois l’architecture complexe") }
  expect(selectCell(child, cfg)?.cell.id).toBe(sol.id)
  expect(selectCell(child, { ...cfg, allowAboveParent: true })?.cell.id).toBe(astra.id)
})

test("similar tasks and uncertain follow-ups keep the current cell", () => {
  const previousTask = task("Implémente le module")
  expect(selectCell({ ...input, previousTask, task: task("Implémente la classe") }, cfg)?.cell).toEqual(input.current)
  expect(selectCell({ ...input, previousTask, task: task("continue") }, cfg)?.cell).toEqual(input.current)
})

test("a large complexity increase can outweigh hot cache", () => {
  const context = { ...input, cacheRead: 30000, contextTokens: 50000, recentChanges: 2, previousTask: input.task }
  expect(selectCell({ ...context, task: task("Migration architecture complexe") }, cfg)?.cell.id).toBe(astra.id)
})

test("hot cache penalizes a small variant change", () => {
  const context = { ...input, candidates: [sol], previousTask: task("Implémente le module"),
    task: { ...task("debug"), difficulty: 0.69 } }
  expect(selectCell(context, cfg)?.cell.variant).toBe("high")
  expect(selectCell({ ...context, cacheRead: 30000 }, cfg)?.cell.variant).toBe("medium")
})

test("an invalid effort falls back to a real cell, and a model without variants uses default", () => {
  const limited = candidate(sol.id, ["low", "high"])
  expect(selectCell({ ...input, candidates: [limited], variant: "medium" }, cfg)?.cell.variant).toBe("low")
  const noVariant = candidate(sol.id, [])
  expect(selectCell({ ...input, candidates: [noVariant], variant: "high" }, cfg)?.decision.variant).toBeNull()
})

test("no candidate can change the provider or exceed required context or tools", () => {
  const options = { ...input, candidates: [{ ...luna, tools: false }, { ...sol, contextLimit: 1000 }, { ...astra, providerID: "other" }],
    task: task("Implémente le module"), contextTokens: 2000 }
  expect(selectCell(options, cfg)).toBeUndefined()
})
