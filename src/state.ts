import type { Context } from "@opencode/plugin/promise/plugin"
import type { Cell, Decision } from "./decision.ts"
import type { Direction, Task } from "./router.ts"

export interface RouteState {
  mode: "AUTO" | "MANUEL" | "PAUSED" | "OFF"
  current?: Cell
  selected?: Cell
  decision?: Decision
  manual?: { cell?: Cell; variant?: string; explicitModel?: boolean }
  agent?: string
  parentModel?: Cell
  task?: Task
  reason?: string
  promptID?: string
  budget: number
  used: number
  cacheRead?: number
  contextTokens?: number
  toolSeries?: boolean
  pending?: { direction: Direction; hint: string }
  history: RouteHistoryEntry[]
  lastTransition?: { at: number; from: string; to: string }
}

export interface RouteHistoryEntry {
  at: number
  from: string
  to: string
  trigger: string
  reason: string
}

export function newState(budget: number): RouteState {
  return { mode: "AUTO", budget, used: 0, history: [] }
}

export async function loadState(ctx: Context, sessionID: string): Promise<RouteState | undefined> {
  try {
    const stored = await ctx.storage.get(`route:${sessionID}`)
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      return
    }
    const state = stored as unknown as Partial<RouteState> & { paused?: boolean }
    return {
      ...state,
      mode: state.mode ?? (state.paused ? "PAUSED" : "AUTO"),
      history: Array.isArray(state.history) ? state.history.filter((entry) => entry && typeof entry === "object") : [],
      used: Number.isFinite(state.used) ? state.used! : 0,
      budget: Number.isFinite(state.budget) ? state.budget! : 1,
    }
  } catch {
    return undefined
  }
}

export async function saveState(ctx: Context, sessionID: string, state: RouteState): Promise<void> {
  await persist(ctx, `route:${sessionID}`, state)
}

export async function persist(ctx: Context, key: string, value: unknown): Promise<void> {
  try {
    await ctx.storage.set(key, JSON.parse(JSON.stringify(value)))
  } catch {
    // Telemetry and routing state are best effort.
  }
}
