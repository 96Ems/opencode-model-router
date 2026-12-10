import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { ModelRouterOptions } from "../src/config.ts"
import plugin from "../src/index.ts"
import type { Cell } from "../src/decision.ts"

const light = { providerID: "openai", id: "gpt-5.6-luna" }
const intermediate = { providerID: "openai", id: "gpt-6.2-sol" }
const strong = { providerID: "openai", id: "gpt-6.2-astra" }
const catalog = [light, intermediate, strong].map((cell) => ({
  ...cell, name: cell.id, enabled: true, status: "active", cost: [],
  capabilities: { tools: true }, limit: { context: 128000 },
  variants: (cell === light ? ["none", "low"] : ["low", "medium", "high", "xhigh"]).map((id) => ({ id })),
}))

async function harness(options: ModelRouterOptions = {}, classifier?: () => unknown, saved?: Map<string, unknown>) {
  const hooks = new Map<string, Function>()
  const rpc = new Map<string, Function>()
  const tools = new Map<string, Function>()
  const store = saved ?? new Map<string, unknown>()
  const messages = new Map<string, { id: string; text: string; type: "user" }[]>()
  const sessions = new Map<string, { parentID?: string; model?: Cell }>()
  const events: unknown[] = []
  let wake: (() => void) | undefined
  const context = {
    options: { logging: { enabled: false }, ...options },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => store.set(key, value),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        signal.addEventListener("abort", () => wake?.())
        while (!signal.aborted) {
          if (events.length) {
            yield events.shift()
          } else {
            await new Promise<void>((resolve) => { wake = resolve })
          }
        }
      },
    },
    session: {
      hook: async (name: string, callback: Function) => hooks.set(name, callback),
      get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID) ?? { model: intermediate },
      context: async ({ sessionID }: { sessionID: string }) => messages.get(sessionID) ?? [],
    },
    rpc: { register: async (_contract: unknown, handlers: Record<string, Function>) => {
      for (const [key, handler] of Object.entries(handlers)) rpc.set(key, handler)
    } },
    tool: { transform: async (transform: Function) => transform({
      add: ({ name, execute }: { name: string; execute: Function }) => tools.set(name, execute),
    }) },
    model: { list: async () => ({ data: catalog }) },
    generate: { text: async () => classifier?.() },
  }
  const done = await plugin.setup(context as unknown as Context)
  let sequence = 0
  return {
    sessions, store, tools, done: () => done?.(),
    async prompt(sessionID: string, text: string, hook = true) {
      const id = `msg-${++sequence}`
      if (hook) await hooks.get("prompt")!({ sessionID, messageID: id, prompt: { text } })
      messages.set(sessionID, [...(messages.get(sessionID) ?? []), { id, text, type: "user" }])
    },
    async resolve(sessionID: string, model = intermediate, agent = "general", kind = "primary") {
      const event = { sessionID, model, agent, kind }
      await hooks.get("experimental.model.resolve")!(event)
      return event.model as Cell
    },
    async emit(type: string, data: object) {
      events.push({ type, id: `event-${++sequence}`, created: Date.now(), data })
      wake?.()
      await Bun.sleep(0)
    },
    snapshot: async (sessionID?: string) => rpc.get("snapshot")!({ sessionID }),
    reroute: async (sessionID: string) => rpc.get("reroute")!({ sessionID }),
    toggleCell: async (key: string) => rpc.get("toggleCell")!({ key }),
  }
}

test("subagent prompt routes on its first primary request and ignores auxiliary requests", async () => {
  const h = await harness()
  try {
    h.sessions.set("child", { parentID: "parent", model: intermediate })
    h.sessions.set("parent", { model: strong })
    await h.prompt("child", "Cherche le fichier", false)
    expect(await h.resolve("child", intermediate, "explore", "title")).toEqual(intermediate)
    expect(await h.resolve("child", intermediate, "explore")).toMatchObject(light)
    expect((await h.snapshot("child")).state.parentModel).toEqual(strong)
  } finally { h.done() }
})

test("blocked cells are never routed automatically to the parent or its child", async () => {
  const h = await harness({ denyCells: ["openai/gpt-6.2-astra#xhigh", "gpt-6.2-sol#xhigh"] })
  try {
    h.sessions.set("child", { parentID: "parent", model: intermediate })
    h.sessions.set("parent", { model: strong })
    await h.prompt("parent", "Conçois une architecture complexe")
    const parent = await h.resolve("parent", intermediate, "build")
    expect(parent.variant).not.toBe("xhigh")
    await h.prompt("child", "Conçois une architecture complexe")
    const child = await h.resolve("child", intermediate, "critique")
    expect(child.variant).not.toBe("xhigh")
    expect((await h.snapshot("child")).state.selected).toEqual(child)
  } finally { h.done() }
})

test("matrix exclusions can be changed through RPC and persist across plugin setups", async () => {
  const saved = new Map<string, unknown>()
  const h = await harness({}, undefined, saved)
  const key = "openai/gpt-6.2-astra#xhigh"
  try {
    expect(await h.toggleCell(key)).toMatchObject({ denied: true, denyCells: [key] })
    expect((await h.snapshot()).denyCells).toEqual([key])
    await h.prompt("s", "Conçois une architecture complexe")
    expect((await h.resolve("s")).variant).not.toBe("xhigh")
    await expect(h.toggleCell("openai/unknown#xhigh")).rejects.toThrow("Cellule indisponible")
  } finally { h.done() }
  const resumed = await harness({}, undefined, saved)
  try {
    expect((await resumed.snapshot()).denyCells).toEqual([key])
    expect(await resumed.toggleCell(key)).toMatchObject({ denied: false, denyCells: [] })
    await resumed.prompt("s2", "Conçois une architecture complexe")
    expect((await resumed.resolve("s2")).variant).toBe("xhigh")
  } finally { resumed.done() }
})

test("the matrix editor refuses to remove the last routable model", async () => {
  const h = await harness({ allowlist: ["gpt-6.2-astra"],
    denyCells: ["gpt-6.2-astra#low", "gpt-6.2-astra#medium", "gpt-6.2-astra#high"] })
  try {
    await expect(h.toggleCell("openai/gpt-6.2-astra#xhigh")).rejects.toThrow("Au moins un modèle")
    expect((await h.snapshot()).denyCells).not.toContain("openai/gpt-6.2-astra#xhigh")
  } finally { h.done() }
})

test("cell exclusions do not override an explicit human model request", async () => {
  const h = await harness({ denyCells: ["gpt-6.2-astra#xhigh"] })
  try {
    await h.prompt("s", "utilise GPT-6.2 Astra xhigh")
    expect(await h.resolve("s")).toEqual({ ...strong, variant: "xhigh" })
    expect((await h.snapshot("s")).state.mode).toBe("MANUEL")
  } finally { h.done() }
})

test("manual selection of model or variant pauses routing across new prompts until explicit reroute", async () => {
  const h = await harness()
  try {
    await h.prompt("s", "Quelle est la capitale du Japon ?")
    expect(await h.resolve("s")).toMatchObject(light)
    for (const selected of [strong, { ...strong, variant: "high" }]) {
      await h.emit("session.model.selected", { sessionID: "s", model: selected })
      await h.prompt("s", "Quelle est la capitale du Japon ?")
      expect(await h.resolve("s", selected)).toEqual(selected)
      expect((await h.snapshot("s")).state.mode).toBe("MANUEL")
    }
    expect(await h.reroute("s")).toEqual({ enabled: true })
    expect(await h.resolve("s", strong)).toMatchObject(light)
  } finally { h.done() }
})

test("selection emitted after reroute does not pause automatic routing again", async () => {
  const h = await harness()
  try {
    await h.prompt("s", "Quelle est la capitale du Japon ?")
    expect(await h.resolve("s")).toMatchObject(light)
    await h.emit("session.model.selected", { sessionID: "s", model: strong })
    expect((await h.snapshot("s")).state.mode).toBe("MANUEL")
    expect(await h.reroute("s")).toEqual({ enabled: true })
    await h.emit("session.model.selected", { sessionID: "s", model: intermediate })
    expect((await h.snapshot("s")).state.mode).toBe("AUTO")
    await h.prompt("s", "Quelle est la capitale de la Chine ?")
    expect(await h.resolve("s", strong)).toMatchObject(light)
    expect((await h.snapshot("s")).state.mode).toBe("AUTO")
  } finally { h.done() }
})

test("explicit model and effort requests are sticky and variant-only requests retain the model", async () => {
  const h = await harness({ rearmOnNewPrompt: true })
  try {
    await h.prompt("s", "utilise GPT-6.2 Sol")
    expect(await h.resolve("s", strong)).toMatchObject(intermediate)
    await h.prompt("s", "continue")
    expect(await h.resolve("s", strong)).toMatchObject(intermediate)
    await h.prompt("v", "utilise high")
    expect(await h.resolve("v")).toEqual({ ...intermediate, variant: "high" })
    await h.prompt("more", "max effort, analyse cette tâche")
    expect(await h.resolve("more")).toEqual({ ...intermediate, variant: "xhigh" })
    expect((await h.snapshot("s")).state.mode).toBe("MANUEL")
    expect((await h.snapshot("v")).state.mode).toBe("MANUEL")
  } finally { h.done() }
})

test("dryRun exposes proposed cell and keeps the actual request unchanged", async () => {
  const h = await harness({ dryRun: true })
  try {
    await h.prompt("s", "Quelle est la capitale du Japon ?")
    expect(await h.resolve("s")).toEqual(intermediate)
    await h.emit("session.step.started", { sessionID: "s", started: Date.now(), model: intermediate, agent: "build" })
    const { state } = await h.snapshot("s")
    expect(state.selected).toMatchObject(light)
    expect(state.current).toEqual(intermediate)
  } finally { h.done() }
})

test("classifier failure or broken JSON does not change or fail the session", async () => {
  for (const classifier of [() => { throw Error("offline") }, () => ({ text: "not JSON" })]) {
    const h = await harness({ router: { id: intermediate.id } }, classifier)
    try {
      await h.prompt("s", "Quelle est la capitale du Japon ?")
      expect(await h.resolve("s")).toMatchObject(light)
      expect((await h.snapshot("s")).state.mode).toBe("AUTO")
    } finally { h.done() }
  }
})

test("invalid classifier fields fall back to a valid decision and bound budget", async () => {
  const h = await harness({ maxBudget: 4, router: { id: intermediate.id } }, () => ({
    text: JSON.stringify({ category: "unknown", modelID: "fake", variant: "fake", turns: 50 }),
  }))
  try {
    await h.prompt("s", "Architecture complexe")
    expect((await h.resolve("s")).id).toBe(strong.id)
    expect((await h.snapshot("s")).state.budget).toBe(4)
  } finally { h.done() }
})

test("stats isolate sessions, filter seven days, and keep zero-dollar usage and cache", async () => {
  const h = await harness()
  try {
    const empty = await h.snapshot()
    expect(empty.total.requests).toBe(0)
    for (const [sessionID, model] of [["p", { ...strong, variant: "low" }], ["c", { ...strong, variant: "high" }],
      ["c", { ...intermediate, variant: "high" }]] as const) {
      await h.emit("session.step.started", { sessionID, model, started: Date.now(), agent: "general" })
      await h.emit("session.step.ended", { sessionID, finish: "stop", cost: 0,
        tokens: { input: 20, output: 4, reasoning: 2, cache: { read: 70, write: 10 } } })
    }
    const view = await h.snapshot("c")
    expect(view.session).toMatchObject({ steps: 2, cacheRead: 140, cacheRate: 0.7, cost: 0, changes: 1 })
    expect(view.total).toMatchObject({ steps: 3, variants: ["low", "high"] })
    expect(view.total.models).toHaveLength(2)
    expect(Object.keys(view.total.cells)).toHaveLength(3)
    expect(view.week.steps).toBe(3)
  } finally { h.done() }
})

test("disabled router, agent allowlist, and provider constraints leave primary requests untouched", async () => {
  const h = await harness({ routeAgents: ["build"] })
  const off = await harness({ enabled: false })
  try {
    await h.prompt("s", "Question simple")
    expect(await h.resolve("s", intermediate, "custom")).toEqual(intermediate)
    const other = { ...intermediate, providerID: "other" }
    expect(await h.resolve("s", other, "build")).toEqual(other)
    expect(await off.resolve("s")).toEqual(intermediate)
    expect((await off.snapshot()).enabled).toBe(false)
  } finally { h.done(); off.done() }
})

test("a legacy paused session has a readable status and can be rearmed", async () => {
  const h = await harness({ rearmOnNewPrompt: true })
  try {
    h.store.set("route:s", { current: intermediate, paused: true })
    expect((await h.snapshot("s")).state).toMatchObject({ mode: "PAUSED", history: [], used: 0 })
    await h.prompt("s", "Quelle est la capitale du Japon ?")
    expect(await h.resolve("s")).toMatchObject(light)
  } finally { h.done() }
})

test("a similar follow-up preserves the used budget and expiry starts a new budget", async () => {
  const h = await harness({ minBudget: 2, maxBudget: 2 })
  try {
    await h.prompt("s", "Quelle est la capitale du Japon ?")
    const first = await h.resolve("s")
    await h.emit("session.step.started", { sessionID: "s", started: Date.now(), model: first, agent: "general" })
    await h.prompt("s", "Quelle est la capitale de la Chine ?")
    expect(await h.resolve("s")).toEqual(first)
    expect((await h.snapshot("s")).state.used).toBe(1)
    await h.emit("session.step.started", { sessionID: "s", started: Date.now(), model: first, agent: "general" })
    expect(await h.resolve("s")).toEqual(first)
    expect((await h.snapshot("s")).state).toMatchObject({ used: 0, budget: 2 })
  } finally { h.done() }
})
