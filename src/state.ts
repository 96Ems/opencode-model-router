export interface RouteHistoryEntry {
  at: number
  from: string
  to: string
  trigger: string
  reason: string
}

export interface RoutePending {
  direction: "up" | "down" | "auto"
  hint: string
}

export interface RouteState {
  current: { providerID: string; id: string }
  reason: string
  /** Number of model steps allowed before re-routing. */
  budget: number
  /** Model steps elapsed since the last route. */
  used: number
  /** Set when a user manually overrode the model; routing stops until re-armed. */
  paused: boolean
  /** Consecutive observed mismatches (used for override detection). */
  mismatches: number
  /** Steps to tolerate a mismatch after a route (switchModel may lag one step). */
  grace: number
  pending?: RoutePending
  updatedAt: number
  history: RouteHistoryEntry[]
}

export const stateKey = (sessionID: string) => `route:${sessionID}`

export async function loadState(ctx: any, sessionID: string): Promise<RouteState | undefined> {
  try {
    const value = await ctx.storage.get(stateKey(sessionID))
    return (value as RouteState | undefined) ?? undefined
  } catch {
    return undefined
  }
}

export async function saveState(ctx: any, sessionID: string, state: RouteState): Promise<void> {
  try {
    await ctx.storage.set(stateKey(sessionID), state)
  } catch {
    // storage failures must never break a session
  }
}
