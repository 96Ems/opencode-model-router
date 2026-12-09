import { expect, test } from "bun:test"
import { aggregate, learnedScore, type Usage } from "../src/stats.ts"

const high = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }
const low = { ...high, variant: "low" }
const day = 86_400_000
const step: Usage = {
  at: day, sessionID: "parent", agent: "general", category: "debug", cell: high,
  step: true, outcome: "success", input: 20, cacheRead: 70, cacheWrite: 10, output: 4, reasoning: 2, cost: 0,
}

test("the learning threshold requires enough observations over time for the exact cohort", () => {
  const usage = Array.from({ length: 5 }, (_, i) => ({ ...step, at: step.at + i * day / 4 }))
  expect(learnedScore(usage.slice(1), "debug", "general", high)).toBe(0)
  expect(learnedScore(usage.map((row) => ({ ...row, at: day })), "debug", "general", high)).toBe(0)
  expect(learnedScore(usage, "debug", "general", high)).toBeGreaterThan(0)
  expect(learnedScore(usage, "debug", "general", low)).toBe(0)
  expect(learnedScore(usage, "debug", "explore", high)).toBe(0)
  expect(learnedScore(usage, "test", "general", high)).toBe(0)
  expect(learnedScore(usage.map((row) => ({ ...row, outcome: "error" })), "debug", "general", high)).toBeLessThan(0)
})

test("rolling statistics use event dates and keep router cost separate", () => {
  const latest = { ...step, at: 9 * day, routed: true, estimatedMiss: 30, modelChanged: true }
  const decision = { ...latest, step: false, routerCost: 0, avoided: true }
  const stats = aggregate([step, latest, decision], 2 * day)
  expect(stats).toMatchObject({
    requests: 1, input: 20, cacheRead: 70, cacheWrite: 10, cacheRate: 0.7,
    routedCache: 70, estimatedMiss: 30, changes: 1, routerCost: 0, routerObserved: true, avoided: 1,
  })
  expect(stats.cells["openai/gpt-6.1-sol#high"]).toMatchObject({ uses: 1, priced: 0, tokens: 106 })
})

test("empty or incomplete local history does not create fictitious measurements", () => {
  expect(aggregate([])).toMatchObject({ requests: 0, cacheRate: 0, cells: {}, routerObserved: false })
  expect(aggregate([{ at: day } as Usage, { ...step, outcome: "cancelled", step: false }]))
    .toMatchObject({ requests: 0, cost: 0 })
})
