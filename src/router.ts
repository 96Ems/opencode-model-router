import type { ResolvedConfig } from "./config.ts"
import type { Logger } from "./logger.ts"
import type { Candidate } from "./models.ts"

export interface RouterDecision {
  providerID: string
  modelID: string
  reason: string
  turns: number
  confidence?: number
}

export interface RouterInput {
  question: string
  summary: string
  hint?: string
  direction?: string
  current?: { providerID: string; id: string }
  candidates: Candidate[]
  defaultBudget: number
  maxBudget: number
}

function fmtCost(n: number): string {
  return n === 0 ? "free" : n.toFixed(2)
}

export function buildRouterPrompt(input: RouterInput): string {
  const lines: string[] = []
  lines.push("You are a model-routing assistant for a coding agent.")
  lines.push(
    "Choose the CHEAPEST model that can still complete the task well. Cost matters most; upgrade only when quality requires it.",
  )
  lines.push("")
  lines.push("## User request")
  lines.push(input.question ? input.question.slice(0, 4000) : "(none)")
  lines.push("")
  lines.push("## Conversation context summary")
  lines.push(input.summary ? input.summary.slice(0, 6000) : "(none)")
  lines.push("")
  if (input.current) {
    lines.push(`## Current model\n${input.current.providerID}/${input.current.id}`)
  }
  if (input.direction && input.direction !== "auto") {
    lines.push("")
    lines.push(
      `## Difficulty hint from the working model\nDirection: ${input.direction}\nReason: ${input.hint ?? "(none)"}`,
    )
  }
  lines.push("")
  lines.push("## Candidate models (USD per 1M tokens; score is optional 0-1 quality estimate)")
  lines.push("providerID/modelID | name | in | out | ctx | tools | score")
  for (const c of input.candidates) {
    lines.push(
      `${c.providerID}/${c.id} | ${c.name} | ${fmtCost(c.inputCost)} | ${fmtCost(
        c.outputCost,
      )} | ${c.contextLimit} | ${c.tools ? "yes" : "no"} | ${c.score ?? "n/a"}`,
    )
  }
  lines.push("")
  lines.push("## Rules")
  lines.push("- Pick exactly one candidate from the list (use its providerID and modelID verbatim).")
  lines.push(
    "- Prefer lower output cost for simple tasks; pick a stronger model only for complex reasoning, architecture or debugging tasks.",
  )
  lines.push(
    `- "turns" is how many more model steps to run before re-evaluating (integer 1..${input.maxBudget}).`,
  )
  lines.push(
    "- If a difficulty hint is present, respect it: 'up' favors stronger models, 'down' favors cheaper ones.",
  )
  lines.push("- Reply with ONLY a single minified JSON object, no markdown, no prose:")
  lines.push(
    `{"providerID":"...","modelID":"...","reason":"...","turns":${input.defaultBudget},"confidence":0.8}`,
  )
  return lines.join("\n")
}

function normalize(obj: any): RouterDecision | undefined {
  if (!obj || typeof obj !== "object") return undefined
  const providerID = obj.providerID ?? obj.provider
  const modelID = obj.modelID ?? obj.model ?? obj.id

  if (typeof modelID === "string" && modelID.includes("/") && typeof providerID !== "string") {
    const [p, ...rest] = modelID.split("/")
    return {
      providerID: p,
      modelID: rest.join("/"),
      reason: String(obj.reason ?? ""),
      turns: Number(obj.turns ?? obj.turnsBeforeReroute ?? 2) || 2,
    }
  }
  if (typeof providerID !== "string" || typeof modelID !== "string") return undefined

  return {
    providerID,
    modelID,
    reason: String(obj.reason ?? ""),
    turns: Number(obj.turns ?? obj.turnsBeforeReroute ?? 2) || 2,
    confidence: typeof obj.confidence === "number" ? obj.confidence : undefined,
  }
}

export function parseDecision(text: string): RouterDecision | undefined {
  if (!text) return undefined
  let t = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim()
  const start = t.indexOf("{")
  const end = t.lastIndexOf("}")
  if (start === -1 || end === -1 || end <= start) return undefined
  const body = t.slice(start, end + 1)
  try {
    return normalize(JSON.parse(body))
  } catch {
    const providerID = body.match(/"providerID"\s*:\s*"([^"]+)"/)?.[1]
    const modelID =
      body.match(/"modelID"\s*:\s*"([^"]+)"/)?.[1] ?? body.match(/"model"\s*:\s*"([^"]+)"/)?.[1]
    if (providerID && modelID) {
      return {
        providerID,
        modelID,
        reason: body.match(/"reason"\s*:\s*"([^"]*)"/)?.[1] ?? "parsed loosely",
        turns: Number(body.match(/"turns"\s*:\s*(\d+)/)?.[1] ?? 2) || 2,
      }
    }
    return undefined
  }
}

function extractText(m: any): string {
  if (!m) return ""
  const c = m.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) {
    return c
      .map((p: any) => {
        if (typeof p === "string") return p
        if (p?.type === "text") return p.text ?? ""
        if (p?.type === "tool-call") return `(tool ${p.toolName ?? p.name ?? "?"})`
        return ""
      })
      .filter(Boolean)
      .join(" ")
  }
  return ""
}

/** Last `maxChars` characters of the transcript, oldest-to-newest. */
export function summarizeMessages(messages: any, maxChars = 2000): string {
  if (!Array.isArray(messages) || messages.length === 0) return ""
  const parts: string[] = []
  let total = 0
  for (let i = messages.length - 1; i >= 0 && total < maxChars; i--) {
    const text = extractText(messages[i])
    if (!text) continue
    const entry = `[${messages[i]?.role ?? "?"}] ${text}`
    parts.unshift(entry)
    total += entry.length
  }
  return parts.join("\n").slice(-maxChars)
}

export async function callRouter(
  ctx: any,
  cfg: ResolvedConfig,
  log: Logger,
  input: RouterInput,
): Promise<RouterDecision | undefined> {
  const prompt = buildRouterPrompt(input)
  log.debug("request", {
    router: `${cfg.router.providerID}/${cfg.router.id}`,
    promptChars: prompt.length,
    candidates: input.candidates.length,
  })
  try {
    const res = await ctx.generate.text({
      model: { providerID: cfg.router.providerID, id: cfg.router.id },
      prompt,
    })
    const text = String(res?.text ?? "")
    log.debug("response", { chars: text.length, text: text.slice(0, 2000) })
    const decision = parseDecision(text)
    log.debug("decision", decision ?? null)
    return decision
  } catch (err) {
    log.error("call-failed", { error: err })
    return undefined
  }
}
