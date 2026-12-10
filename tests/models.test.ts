import { describe, expect, test } from "bun:test"
import { collectCandidates, nearestVariant } from "../src/models.ts"
import { resolveConfig } from "../src/config.ts"
import type { Context } from "@opencode/plugin/promise/plugin"

const config = resolveConfig({ logging: { enabled: false } })
const model = (id: string, variants: string[] = []) => ({
  providerID: "openai", id, name: id, status: "active", enabled: true,
  variants: variants.map((id) => ({ id, settings: { reasoningEffort: id } })),
  capabilities: { tools: true }, cost: [], limit: { context: 128000 },
})
const catalog = (models: unknown[]) => ({ model: { list: async () => ({ data: models }) } }) as Pick<Context, "model">

describe("live candidate matrix", () => {
  test("reads variant IDs from the V2.5 catalog objects", async () => {
    const [candidate] = await collectCandidates(catalog([model("gpt-6-sol", ["low", "high"])]), config)
    expect(candidate.variants).toEqual(["low", "high"])
  })
  test("keeps a model without variants on its provider default", async () => {
    const [candidate] = await collectCandidates(catalog([model("gpt-6-sol")]), config)
    expect(nearestVariant(candidate, "high")).toBeUndefined()
  })
  test("maps medium to the closest compatible effort, preferring the lower tie", async () => {
    const [candidate] = await collectCandidates(catalog([model("gpt-6-sol", ["high", "low"])]), config)
    expect(nearestVariant(candidate, "medium")).toBe("low")
  })
  test("never routes to another provider or an unapproved model", async () => {
    const result = await collectCandidates(catalog([
      model("unknown"), { ...model("gpt-6-sol"), providerID: "other" }, model("gpt-6-sol"),
    ]), config)
    expect(result.map((m) => m.id)).toEqual(["gpt-6-sol"])
  })
  test("handles an empty or failing catalog", async () => {
    expect(await collectCandidates(catalog([]), config)).toEqual([])
    expect(await collectCandidates({ model: { list: async () => { throw Error("offline") } } } as Pick<Context, "model">, config)).toEqual([])
  })
  test("preserves allowlist and denylist filters", async () => {
    const result = await collectCandidates(catalog([model("gpt-6-sol"), model("gpt-6.1-sol")]),
      resolveConfig({ allowlist: ["gpt-6-sol"], denylist: ["openai/gpt-6.1-sol"] }))
    expect(result.map((m) => m.id)).toEqual(["gpt-6-sol"])
  })
  test("blocks only configured model/variant combinations, including provider defaults", async () => {
    const result = await collectCandidates(catalog([
      model("gpt-6-astra", ["medium", "high", "xhigh"]),
      model("gpt-6-sol", ["medium"]),
      model("gpt-5.6-luna"),
    ]), resolveConfig({ denyCells: [
      "openai/gpt-6-astra#xhigh", "gpt-6-sol#medium", "gpt-5.6-luna#default",
    ] }))
    expect(result.map((m) => [m.id, m.variants])).toEqual([["gpt-6-astra", ["medium", "high"]]])
  })
})
