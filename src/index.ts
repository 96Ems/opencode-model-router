import { Model, Plugin, Provider } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { resolveConfig } from "./config.ts"
import { cellLabel, sameCell, selectCell, withinParent, type Cell } from "./decision.ts"
import { createLogger } from "./logger.ts"
import { collectCandidates, EFFORTS, isCellDenied, MODEL_CANDIDATES, nearestVariant } from "./models.ts"
import { classify, type Direction } from "./router.ts"
import { RouterRPC } from "./rpc.ts"
import { loadState, newState, persist, saveState, type RouteState } from "./state.ts"
import { aggregate, usageKey, type Usage } from "./stats.ts"

async function readUsage(ctx: Context, prefix = "usage:"): Promise<Usage[]> {
  const usage: Usage[] = []
  let after: string | undefined
  do {
    const page = await ctx.storage.scan({ prefix, after, limit: 200 })
    for (const entry of page.entries) {
      usage.push(entry.value as unknown as Usage)
    }
    after = page.next
  } while (after)
  return usage.filter((row) => row?.cell?.id && Number.isFinite(row.at))
}

function manualRequest(text: string) {
  const explicitEffort = EFFORTS.find((effort) => new RegExp(
    `^(?:${effort}\\s+effort|effort\\s+${effort})(?:$|[.,!:\\s])`, "iu",
  ).test(text.trim()))
  if (explicitEffort) {
    return { model: undefined, variant: explicitEffort }
  }
  const match = /^(?:peux-tu\s+)?(?:utilise(?:r|z)?|use|switch to|passe (?:sur|à))\s+([^\n.!?]+(?:\.\d[^\n!?]*)?)/iu.exec(text.trim())
  if (!match) {
    return undefined
  }
  const value = match[1].trim().toLowerCase()
  const normalized = value.replace(/^openai\//, "").replace(/[-\s]+/g, " ")
  const model = MODEL_CANDIDATES.find((id) => {
    const name = id.replace(/-/g, " ")
    return normalized === name || normalized.startsWith(`${name} `) || normalized.startsWith(`${name}#`)
  })
  const variant = EFFORTS.find((effort) => new RegExp(`(?:^|[#\\s])${effort}(?:$|\\s)`).test(value))
  if (model || variant) {
    return { model, variant }
  }
}

function modelRef(cell: Cell): Model.Ref {
  const ref = { providerID: Provider.ID.make(cell.providerID), id: Model.ID.make(cell.id) }
  if (cell.variant !== undefined) {
    return { ...ref, variant: Model.VariantID.make(cell.variant) }
  }
  return ref
}

export default Plugin.define({
  id: "model-router",
  async setup(ctx) {
    const cfg = resolveConfig(ctx.options)
    const log = createLogger(cfg.logging)
    const drafts = new Map<string, { id: string; text: string }>()
    const locks = new Map<string, Promise<unknown>>()
    const active = new Map<string, Omit<Usage, "outcome">>()
    let learning: Promise<Usage[]> | undefined
    const abort = new AbortController()
    let notify = (_sessionID: string) => {}
    try {
      const saved = await ctx.storage.get("matrix:denyCells")
      if (Array.isArray(saved) && saved.every((value) => typeof value === "string")) {
        cfg.denyCells = saved
      }
    } catch {
      log.warn("matrix.load.failed")
    }

    async function save(sessionID: string, state: RouteState) {
      await saveState(ctx, sessionID, state)
      notify(sessionID)
    }

    function serialized<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
      const task = (locks.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(operation)
      locks.set(sessionID, task)
      const cleanup = () => {
        if (locks.get(sessionID) === task) {
          locks.delete(sessionID)
        }
      }
      void task.then(cleanup, cleanup)
      return task
    }

    async function reroute(sessionID: string, direction: Direction, hint: string, user: boolean) {
      return serialized(sessionID, async () => {
        const state = await loadState(ctx, sessionID) ?? newState(cfg.defaultBudget)
        if (!cfg.enabled || (!user && state.mode === "MANUEL")) {
          return false
        }
        state.mode = "AUTO"
        delete state.manual
        state.pending = { direction, hint }
        await save(sessionID, state)
        return true
      })
    }

    try {
      const registration = await ctx.rpc.register(RouterRPC, {
        snapshot: async (input) => {
          const { sessionID, compact } = input as { sessionID?: string; compact?: boolean }
          const state = sessionID ? await loadState(ctx, sessionID) : undefined
          if (compact) {
            return JSON.parse(JSON.stringify({ enabled: cfg.enabled, dryRun: cfg.dryRun, state: state ?? null }))
          }
          const [candidates, usage, catalog] = await Promise.all([
            collectCandidates(ctx, { ...cfg, denyCells: [] }), readUsage(ctx).catch(() => []), ctx.model.list().catch(() => undefined),
          ])
          const payload = {
            enabled: cfg.enabled, dryRun: cfg.dryRun, referenceModel: cfg.referenceModel,
            referenceAvailable: catalog?.data.some((model) =>
              model.enabled && model.status === "active" && `${model.providerID}/${model.id}` === cfg.referenceModel) ?? false,
            state: state ?? null, candidates, denyCells: cfg.denyCells,
            session: aggregate(usage.filter((row) => row.sessionID === sessionID)),
            week: aggregate(usage, Date.now() - 7 * 86400_000),
            total: aggregate(usage),
          }
          return JSON.parse(JSON.stringify(payload))
        },
        reroute: async (input) => {
          const { sessionID } = input as { sessionID: string }
          return { enabled: await reroute(sessionID, "auto", "", true) }
        },
        toggleCell: async (input) => serialized("matrix", async () => {
          const { key } = input as { key: string }
          const candidates = await collectCandidates(ctx, { ...cfg, denyCells: [] })
          const cell = candidates.some((model) => {
            const prefix = `${model.providerID}/${model.id}#`
            if (!key.startsWith(prefix)) {
              return false
            }
            const variant = key.slice(prefix.length)
            return variant === "default" || model.variants.includes(variant)
          })
          if (!cell) {
            throw new Error("Cellule indisponible")
          }
          const denied = !cfg.denyCells.includes(key)
          let denyCells = cfg.denyCells.filter((entry) => entry !== key)
          if (denied) {
            denyCells = [...cfg.denyCells, key]
          }
          if (denied && !(await collectCandidates(ctx, { ...cfg, denyCells })).length) {
            throw new Error("Au moins un modèle doit rester disponible")
          }
          await ctx.storage.set("matrix:denyCells", denyCells)
          cfg.denyCells = denyCells
          return { denied, denyCells }
        }),
      })
      if (registration?.events) {
        notify = (sessionID) => { void registration.events.emit("changed", { sessionID }).catch(() => {}) }
      }
    } catch {
      log.warn("rpc.unavailable")
    }

    await ctx.session.hook("prompt", (event) => {
      if (cfg.enabled) {
        drafts.set(event.sessionID, { id: event.messageID, text: event.prompt.text })
      }
    })

    await ctx.session.hook("experimental.model.resolve", async (event) => {
      if (!cfg.enabled || event.kind !== "primary" || event.model.providerID !== "openai" ||
          (cfg.routeAgents?.length && !cfg.routeAgents.includes(event.agent))) {
        return
      }
      try {
        await serialized(event.sessionID, async () => {
          const { sessionID, agent } = event
          const observed = event.model
          const state = await loadState(ctx, sessionID) ?? newState(cfg.defaultBudget)
          const info = await ctx.session.get({ sessionID })
          let parent: Cell | undefined
          if (info.parentID) {
            const parentState = await loadState(ctx, info.parentID)
            parent = parentState?.current ?? (await ctx.session.get({ sessionID: info.parentID })).model
            if (!parent && !cfg.allowAboveParent) {
              return
            }
          }
          state.parentModel = parent
          state.agent = agent

          const messages = await ctx.session.context({ sessionID })
          const user = messages.slice().reverse().find((message) => message.type === "user")
          // A queued draft does not supersede the latest delivered prompt.
          const draft = drafts.get(sessionID)
          const prompt = user ?? draft
          if (draft && prompt?.id === draft.id) {
            drafts.delete(sessionID)
          }
          const fresh = !!prompt && prompt.id !== state.promptID
          const explicit = fresh ? manualRequest(prompt.text) : undefined
          if (fresh) {
            state.promptID = prompt.id
          }
          if (fresh && cfg.rearmOnNewPrompt && state.mode === "PAUSED") {
            state.mode = "AUTO"
            delete state.manual
          }
          const candidates = await collectCandidates(ctx, cfg)
          if (explicit?.model) {
            state.mode = "MANUEL"
            state.reason = "modèle demandé dans le prompt"
            state.manual = { explicitModel: true }
            const { data: catalog } = await ctx.model.list()
            const selected = catalog.find((model) => model.providerID === observed.providerID &&
              model.id === explicit.model && model.enabled && model.status === "active")
            if (selected) {
              state.manual.cell = { providerID: selected.providerID, id: selected.id }
              if (explicit.variant) {
                state.manual.cell.variant = nearestVariant({
                  variants: selected.variants.map((variant) => variant.id),
                }, explicit.variant)
              }
            }
          } else if (explicit?.variant) {
            state.mode = "MANUEL"
            state.reason = "variante demandée dans le prompt"
            state.manual = { variant: explicit.variant }
          }
          if (state.mode === "MANUEL" && !state.manual?.variant && !state.pending) {
            const manual = state.manual?.cell
            const catalog = manual && !cfg.dryRun ? (await ctx.model.list()).data : []
            if (manual && catalog.some((m) => m.providerID === manual.providerID && m.id === manual.id &&
                m.enabled && m.status === "active" && (!manual.variant || m.variants.some((v) => v.id === manual.variant)))) {
              event.model = modelRef(manual)
            }
            state.selected = manual ?? observed
            await save(sessionID, state)
            return
          }
          const valid = (cell?: Cell) => candidates.some((model) => model.id === cell?.id && model.providerID === cell.providerID &&
              !isCellDenied(cfg, cell!) &&
              withinParent(model, parent, cfg) && (!cell.variant || model.variants.includes(cell.variant)))
          if (state.mode === "PAUSED" && !state.pending) {
            if (!cfg.dryRun && valid(state.selected)) {
              event.model = modelRef(state.selected!)
            }
            return
          }
          const current = state.current?.providerID === observed.providerID ? state.current : observed
          if (state.manual?.variant) {
            const model = (await ctx.model.list()).data.find((item) => item.providerID === current.providerID && item.id === current.id)
            if (model) {
              const cell = { providerID: current.providerID, id: current.id,
                variant: nearestVariant({ variants: model.variants.map((item) => item.id) }, state.manual.variant) }
              state.selected = cell
              if (!cfg.dryRun) {
                event.model = modelRef(cell)
              }
            }
            await save(sessionID, state)
            return
          }
          const reevaluate = fresh || !valid(state.selected) || state.used >= state.budget || !!state.pending
          if (!reevaluate) {
            if (!cfg.dryRun && valid(state.selected)) {
              event.model = modelRef(state.selected!)
            }
            return
          }

          const summary = messages.slice(-12).flatMap((message) => {
            if (message.id !== prompt?.id && message.type === "user") {
              return [message.text.slice(-350)]
            }
            if (message.type === "compaction" && message.status === "completed") {
              return [message.summary]
            }
            return []
          }).join("\n").slice(-3000)
          const contextTokens = Math.max(state.contextTokens ?? 0, Math.ceil((summary.length + (prompt?.text.length ?? 0)) / 4))
          const pending = state.pending
          delete state.pending
          try {
            const { task, routerCost } = await classify(ctx, cfg, {
              question: prompt?.text ?? "", summary, agent, steps: state.used,
              contextTokens, hint: pending?.hint,
            })
            learning ??= readUsage(ctx).catch(() => [])
            const usage = await learning
            const selected = selectCell({
              candidates, task, agent, current, parent, previousTask: state.task, usage,
              contextTokens, cacheRead: state.cacheRead ?? 0,
              recentChanges: state.history.filter((entry) => entry.at > Date.now() - 600000 && entry.from !== entry.to).length,
              toolSeries: !fresh && state.toolSeries, direction: pending?.direction, variant: state.manual?.variant,
            }, cfg)
            if (!selected) {
              state.reason = "aucune cellule compatible"
              state.selected = undefined
              state.mode = "PAUSED"
            } else {
              const { cell, decision } = selected
              const retainBudget = sameCell(current, cell) && state.used < state.budget && !pending
              if (!retainBudget) {
                state.budget = decision.turns
                state.used = 0
              }
              decision.turns = state.budget
              state.selected = cell
              state.decision = decision
              state.task = task
              state.mode = state.manual?.variant ? "MANUEL" : "AUTO"
              state.reason = decision.reason
              const at = Date.now()
              state.history = [...state.history, {
                at, from: cellLabel(current), to: cellLabel(cell),
                trigger: pending ? `tool:${pending.direction}` : fresh ? "prompt" : "budget",
                reason: decision.reason,
              }].slice(-20)
              if (routerCost !== undefined || selected.kept) {
                void persist(ctx, usageKey(sessionID, `decision:${at}:${state.promptID ?? ""}`), {
                  at, sessionID, cell, agent, routerCost, avoided: selected.kept,
                  outcome: "success", step: false,
                } satisfies Usage)
              }
              if (!cfg.dryRun) {
                event.model = modelRef(cell)
              }
              log.info(cfg.dryRun ? "dry-run" : "decision", { sessionID, ...decision })
            }
          } catch {
            state.mode = "PAUSED"
            state.reason = "classification indisponible · combinaison conservée"
            if (!cfg.dryRun && valid(state.selected)) {
              event.model = modelRef(state.selected!)
            }
          }
          await save(sessionID, state)
        })
      } catch {
        log.warn("resolve.failed")
      }
    })

    await ctx.session.hook("context", (event) => {
      if (event.model.providerID !== "openai") {
        drafts.delete(event.sessionID)
      }
    })

    async function observe() {
      for await (const event of ctx.event.subscribe({ signal: abort.signal, types: [
        "session.step.started", "session.step.ended", "session.step.failed",
        "session.model.selected", "session.execution.interrupted", "session.execution.failed",
        "session.inbox.cancelled", "session.deleted",
      ] })) {
        const data = event.data
        const sessionID = data.sessionID
        try {
          await serialized(sessionID, async () => {
            if (event.type === "session.deleted") {
              active.delete(sessionID)
              drafts.delete(sessionID)
              return
            }
            const state = await loadState(ctx, sessionID) ?? newState(cfg.defaultBudget)
            if (event.type === "session.model.selected") {
              const selected = event.data.model as Cell
              if (cfg.enabled && !cfg.dryRun && cfg.respectUserOverride &&
                  !state.pending && !sameCell(selected, state.selected)) {
                state.mode = "MANUEL"
                state.manual = {}
                state.selected = selected
                state.reason = "sélection manuelle dans OpenCode"
                state.pending = undefined
                await save(sessionID, state)
              }
              return
            }
            if (event.type === "session.step.started") {
              const { model, agent } = event.data
              const modelChanged = !!state.current && (model.id !== state.current.id || model.providerID !== state.current.providerID)
              const variantChanged = !!state.current && model.variant !== state.current.variant
              if (modelChanged || variantChanged) {
                state.lastTransition = { at: event.created, from: cellLabel(state.current), to: cellLabel(model) }
              }
              active.set(sessionID, {
                at: event.data.started, sessionID, cell: model, agent, category: state.task?.category,
                reason: state.reason, step: true, modelChanged, variantChanged,
                routed: !cfg.dryRun && state.mode === "AUTO" && sameCell(model, state.selected),
                estimatedMiss: modelChanged && !cfg.dryRun && state.mode === "AUTO" && sameCell(model, state.selected) ? state.cacheRead : 0,
              })
              state.current = model
              state.agent = agent
              state.used++
              await save(sessionID, state)
              return
            }
            let step = active.get(sessionID)
            if (event.type === "session.inbox.cancelled") {
              if (state.current) {
                await persist(ctx, usageKey(sessionID, event.id), {
                  at: event.created, sessionID, cell: state.current, agent: state.agent ?? "—",
                  category: state.task?.category, outcome: "cancelled", step: false, reason: state.reason,
                } satisfies Usage)
              }
              return
            }
            if (!step) {
              return
            }
            active.delete(sessionID)
            let outcome: Usage["outcome"] = "error"
            if (event.type === "session.execution.interrupted") {
              outcome = "interrupted"
            }
            if (event.type === "session.step.ended" || event.type === "session.step.failed") {
              const { tokens, cost } = event.data
              step = {
                ...step, input: tokens?.input, output: tokens?.output, reasoning: tokens?.reasoning,
                cacheRead: tokens?.cache.read, cacheWrite: tokens?.cache.write, cost,
                estimatedMiss: Math.max(0, (step.estimatedMiss ?? 0) - (tokens?.cache.read ?? 0)),
              }
              if (event.type === "session.step.ended") {
                outcome = event.data.finish === "stop" || event.data.finish === "tool-calls" ? "success" : "error"
                state.toolSeries = event.data.finish === "tool-calls"
              }
              state.cacheRead = tokens?.cache.read
              state.contextTokens = (tokens?.input ?? 0) + (tokens?.cache.read ?? 0) + (tokens?.cache.write ?? 0)
              await save(sessionID, state)
            }
            const row = { ...step, duration: Math.max(0, event.created - step.at), outcome }
            await persist(ctx, usageKey(sessionID, event.id), row)
            if (learning) {
              (await learning).push(row)
            }
          })
        } catch {
          log.warn("event.failed", { type: event.type })
        }
      }
    }
    void observe().catch(() => log.warn("events.unavailable"))

    if (cfg.enabled && cfg.includeRerouteTool) {
      await ctx.tool.transform((tools) => {
        tools.add({
          name: "reroute", description: "Re-evaluate task difficulty before the next step.",
          input: { type: "object", properties: { direction: { enum: ["up", "down", "auto"] }, reason: { type: "string" } },
            required: ["reason"], additionalProperties: false },
          options: { namespace: "router", codemode: true },
          execute: async (args, tool) => {
            const { direction, reason } = args as { direction?: Direction; reason: string }
            const applied = await reroute(tool.sessionID, direction ?? "auto", reason.slice(0, 400), false)
            return { content: applied ? "Reroute requested." : "Manual selection: use /router-reroute to resume." }
          },
        })
        tools.add({
          name: "route_status", description: "Show the actual and selected routing cells.",
          input: { type: "object", additionalProperties: false },
          options: { namespace: "router", codemode: true },
          execute: async (_args, tool) => {
            const state = await loadState(ctx, tool.sessionID)
            return { content: `${state?.mode ?? "AUTO"} · ${cellLabel(state?.current)} · ${state?.used ?? 0}/${state?.budget ?? cfg.defaultBudget}\n${state?.reason ?? "No decision yet."}` }
          },
        })
      })
    }
    return () => abort.abort()
  },
})
