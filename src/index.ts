/**
 * model-router — OpenCode V2 plugin.
 *
 * Automatically routes a session to the cheapest model capable of the task,
 * using a single intermediate "router" model call. See
 * ../ADR-0001-routage-automatique-des-modeles.md.
 *
 * Design notes:
 *  - `ctx.generate.text` is used for the router call: no session, no tools,
 *    no history pollution, and it does not re-enter the `context` hook.
 *  - Every hook callback is wrapped: a bug here must never break a session.
 *  - A dedicated JSONL log file records every decision and every caught error.
 */

import { createLogger } from "./logger.ts"
import { resolveConfig } from "./config.ts"
import { loadState, saveState, type RouteState } from "./state.ts"
import { collectCandidates, type Candidate } from "./models.ts"
import { callRouter, summarizeMessages, type RouterDecision } from "./router.ts"

const MAX_HISTORY = 20
const SUMMARY_CHARS = 2000
const GRACE_STEPS = 3

function label(ref: { providerID?: string; id?: string } | undefined): string {
  return `${ref?.providerID ?? "?"}/${ref?.id ?? "?"}`
}

export default {
  id: "model-router",
  setup: async (ctx: any) => {
    const cfg = resolveConfig(ctx.options ?? {})
    const log = createLogger(cfg.logging)

    log.info("plugin.setup", {
      enabled: cfg.enabled,
      dryRun: cfg.dryRun,
      router: `${cfg.router.providerID}/${cfg.router.id}`,
      defaultBudget: cfg.defaultBudget,
      minBudget: cfg.minBudget,
      maxBudget: cfg.maxBudget,
      maxCandidates: cfg.maxCandidates,
      respectUserOverride: cfg.respectUserOverride,
      logFile: cfg.logging.file,
    })

    if (!cfg.enabled) {
      log.warn("plugin.disabled", { reason: "options.enabled=false" })
      return
    }

    const buildState = (
      match: Candidate,
      decision: RouterDecision,
      trigger: string,
      previous: RouteState | undefined,
    ): RouteState => {
      const budget = Math.max(
        cfg.minBudget,
        Math.min(cfg.maxBudget, Math.floor(decision.turns || cfg.defaultBudget)),
      )
      return {
        current: { providerID: match.providerID, id: match.id },
        reason: decision.reason || "",
        budget,
        used: 0,
        paused: false,
        mismatches: 0,
        grace: GRACE_STEPS,
        pending: undefined,
        updatedAt: Date.now(),
        history: [
          ...(previous?.history ?? []),
          {
            at: Date.now(),
            from: previous ? label(previous.current) : "-",
            to: label(match),
            trigger,
            reason: decision.reason || "",
          },
        ].slice(-MAX_HISTORY),
      }
    }

    const route = async (
      sessionID: string,
      opts: {
        trigger: string
        question?: string
        summary?: string
        hint?: string
        direction?: string
        previous?: RouteState
        observed?: { providerID: string; id: string }
      },
    ): Promise<RouteState | undefined> => {
      const rlog = log.withScope("route")
      const candidates = await collectCandidates(ctx, cfg)
      if (candidates.length === 0) {
        rlog.warn("no-candidates", { sessionID })
        return undefined
      }

      const decision = await callRouter(ctx, cfg, rlog, {
        question: opts.question ?? "",
        summary: opts.summary ?? "",
        hint: opts.hint,
        direction: opts.direction,
        current: opts.previous?.current,
        candidates,
        defaultBudget: cfg.defaultBudget,
        maxBudget: cfg.maxBudget,
      })
      if (!decision) {
        rlog.warn("no-decision", { sessionID, trigger: opts.trigger })
        return undefined
      }

      const match = candidates.find(
        (c) => c.providerID === decision.providerID && c.id === decision.modelID,
      )
      if (!match) {
        rlog.warn("unknown-model", {
          sessionID,
          decided: `${decision.providerID}/${decision.modelID}`,
        })
        return undefined
      }

      const state = buildState(match, decision, opts.trigger, opts.previous)
      await saveState(ctx, sessionID, state)

      const sameAsCurrent =
        !!opts.observed &&
        opts.observed.providerID === match.providerID &&
        opts.observed.id === match.id

      if (cfg.dryRun) {
        rlog.info("dry-run", {
          sessionID,
          to: label(state.current),
          budget: state.budget,
          trigger: opts.trigger,
          reason: state.reason,
        })
        return state
      }

      if (sameAsCurrent) {
        rlog.info("kept", {
          sessionID,
          model: label(state.current),
          budget: state.budget,
          trigger: opts.trigger,
        })
        return state
      }

      try {
        await ctx.session.switchModel({
          sessionID,
          model: { providerID: match.providerID, id: match.id },
        })
        rlog.info("applied", {
          sessionID,
          to: label(state.current),
          budget: state.budget,
          trigger: opts.trigger,
          confidence: decision.confidence,
          reason: state.reason,
        })
      } catch (err) {
        rlog.error("switch-failed", { sessionID, to: label(state.current), error: err })
      }
      return state
    }

    // ---- prompt hook: initial route (runs before model resolution) --------
    await ctx.session.hook("prompt", async (event: any) => {
      const h = log.withScope("hook.prompt")
      try {
        const sessionID = event?.sessionID
        if (!sessionID) return
        const existing = await loadState(ctx, sessionID)
        if (existing?.paused && !cfg.rearmOnNewPrompt) {
          h.debug("skip-paused", { sessionID })
          return
        }
        const question = String(event?.prompt?.text ?? "")
        h.debug("enter", { sessionID, text: question.slice(0, 300) })
        let observed: { providerID: string; id: string } | undefined
        try {
          const info = await ctx.session.get({ sessionID })
          if (info?.model?.providerID && info?.model?.id) {
            observed = { providerID: info.model.providerID, id: info.model.id }
          }
        } catch {
          observed = undefined
        }
        await route(sessionID, { trigger: "prompt", question, previous: existing, observed })
      } catch (err) {
        h.error("error", { error: err })
      }
    })

    // ---- context hook: turn counter + periodic / forced re-route ----------
    await ctx.session.hook("context", async (event: any) => {
      const h = log.withScope("hook.context")
      try {
        const sessionID = event?.sessionID
        if (!sessionID) return
        const ref = event?.model ?? {}
        let state = await loadState(ctx, sessionID)

        h.debug("enter", {
          sessionID,
          agent: event?.agent,
          model: label(ref),
          state: state
            ? {
                current: label(state.current),
                used: state.used,
                budget: state.budget,
                paused: state.paused,
                pending: state.pending ?? null,
              }
            : null,
        })

        if (cfg.routeAgents && Array.isArray(cfg.routeAgents) && cfg.routeAgents.length > 0) {
          if (event?.agent && !cfg.routeAgents.includes(event.agent)) {
            h.debug("skip-agent", { sessionID, agent: event.agent })
            return
          }
        }

        if (!state) {
          const routed = await route(sessionID, {
            trigger: "context-init",
            summary: summarizeMessages(event?.messages, SUMMARY_CHARS),
            observed: { providerID: ref.providerID, id: ref.id },
          })
          if (!routed) {
            // Avoid retrying the router on every single step.
            await saveState(ctx, sessionID, {
              current: { providerID: ref.providerID ?? "", id: ref.id ?? "" },
              reason: "route-failed fallback",
              budget: cfg.defaultBudget,
              used: 1,
              paused: true,
              mismatches: 0,
              grace: 0,
              updatedAt: Date.now(),
              history: [],
            })
          }
          return
        }

        // User override detection, with grace for switchModel latency.
        const matches =
          state.current.providerID === ref.providerID && state.current.id === ref.id
        if (matches) {
          state.grace = 0
          state.mismatches = 0
        } else if (state.grace > 0) {
          state.grace -= 1
          h.debug("grace", {
            sessionID,
            expected: label(state.current),
            actual: label(ref),
            grace: state.grace,
          })
        } else {
          state.mismatches += 1
          if (cfg.respectUserOverride && !state.paused && state.mismatches >= 2) {
            state.paused = true
            h.warn("user-override-detected", {
              sessionID,
              expected: label(state.current),
              actual: label(ref),
            })
          }
        }

        // Forced re-route requested by the working model (tool).
        if (state.pending) {
          const pending = state.pending
          state.pending = undefined
          state.used += 1
          await saveState(ctx, sessionID, state)
          h.info("forced-reroute", { sessionID, direction: pending.direction })
          await route(sessionID, {
            trigger: `tool:${pending.direction}`,
            summary: summarizeMessages(event?.messages, SUMMARY_CHARS),
            hint: pending.hint,
            direction: pending.direction,
            previous: state,
            observed: { providerID: ref.providerID, id: ref.id },
          })
          return
        }

        if (state.paused) {
          await saveState(ctx, sessionID, state)
          return
        }

        state.used += 1
        await saveState(ctx, sessionID, state)
        if (state.used >= state.budget) {
          h.info("budget-exhausted", { sessionID, used: state.used, budget: state.budget })
          await route(sessionID, {
            trigger: "budget",
            summary: summarizeMessages(event?.messages, SUMMARY_CHARS),
            previous: state,
            observed: { providerID: ref.providerID, id: ref.id },
          })
        }
      } catch (err) {
        h.error("error", { error: err })
      }
    })

    // ---- tools ------------------------------------------------------------
    if (cfg.includeRerouteTool) {
      await ctx.tool.transform((tools: any) => {
        tools.add({
          name: "reroute",
          description:
            "Force the model router to re-evaluate which model should handle this task. " +
            "Call it when the task turned out harder than expected (direction 'up'), " +
            "simpler than expected (direction 'down'), or when unsure ('auto'). " +
            "The router re-evaluates before your next turn.",
          input: {
            type: "object",
            properties: {
              direction: {
                type: "string",
                enum: ["up", "down", "auto"],
                description: "Expected change in difficulty.",
              },
              reason: { type: "string", description: "Why the routing should change." },
            },
            required: ["reason"],
            additionalProperties: false,
          },
          options: { namespace: "router", codemode: true },
          execute: async (args: any, tctx: any) => {
            const h = log.withScope("tool.reroute")
            try {
              const sessionID = tctx?.sessionID
              let state = await loadState(ctx, sessionID)
              if (!state) {
                state = {
                  current: { providerID: "", id: "" },
                  reason: "pending",
                  budget: cfg.defaultBudget,
                  used: 0,
                  paused: false,
                  mismatches: 0,
                  grace: 0,
                  updatedAt: Date.now(),
                  history: [],
                }
              }
              const direction =
                args?.direction === "up" || args?.direction === "down" ? args.direction : "auto"
              state.pending = { direction, hint: String(args?.reason ?? "") }
              await saveState(ctx, sessionID, state)
              h.info("requested", { sessionID, direction, reason: state.pending.hint })
              return {
                content: `Reroute requested (${direction}). The router will re-evaluate before your next turn.`,
              }
            } catch (err) {
              h.error("error", { error: err })
              return { content: `reroute failed: ${err instanceof Error ? err.message : String(err)}` }
            }
          },
        })

        tools.add({
          name: "route_status",
          description:
            "Show the current model routing state for this session: selected model, reason, turns used/budget, paused, pending.",
          input: { type: "object", properties: {}, additionalProperties: false },
          options: { namespace: "router", codemode: true },
          execute: async (_args: any, tctx: any) => {
            try {
              const state = await loadState(ctx, tctx?.sessionID)
              if (!state) return { content: "No routing state for this session yet." }
              return {
                content: [
                  `model   : ${label(state.current)}`,
                  `reason  : ${state.reason}`,
                  `turns   : used ${state.used} / budget ${state.budget}`,
                  `paused  : ${state.paused}`,
                  `pending : ${state.pending ? `${state.pending.direction} — ${state.pending.hint}` : "none"}`,
                  "history :",
                  ...state.history
                    .slice(-5)
                    .map((e) => `  - ${new Date(e.at).toISOString()} ${e.trigger}: ${e.from} -> ${e.to} (${e.reason})`),
                ].join("\n"),
              }
            } catch (err) {
              return { content: `route_status failed: ${err instanceof Error ? err.message : String(err)}` }
            }
          },
        })
      })
    }

    log.info("plugin.ready", {
      tools: cfg.includeRerouteTool ? ["reroute", "route_status"] : [],
    })
  },
}
