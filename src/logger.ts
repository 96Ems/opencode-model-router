import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

export type LogLevel = "debug" | "info" | "warn" | "error"

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface LoggerConfig {
  enabled: boolean
  file: string
  level: LogLevel
}

/** Turn anything into something JSON-serialisable without ever throwing. */
function safe(value: unknown): unknown {
  try {
    if (value === undefined) return null
    if (typeof value === "bigint") return value.toString()
    if (value && typeof value === "object") {
      const o = value as Record<string, unknown>
      if (typeof o.message === "string" || typeof o.stack === "string") {
        return {
          name: o.name ?? "Error",
          message: o.message,
          stack: typeof o.stack === "string" ? String(o.stack).split("\n").slice(0, 6).join("\n") : undefined,
          cause: o.cause !== undefined ? safe(o.cause) : undefined,
        }
      }
      const seen = new WeakSet<object>()
      return JSON.parse(
        JSON.stringify(value, (_k, v) => {
          if (v && typeof v === "object") {
            if (seen.has(v)) return "[Circular]"
            seen.add(v)
            if (typeof (v as { message?: unknown }).message === "string") {
              return {
                name: (v as { name?: unknown }).name,
                message: (v as { message?: unknown }).message,
              }
            }
          }
          return v
        }),
      )
    }
    return value
  } catch {
    try {
      return String(value)
    } catch {
      return "[unserialisable]"
    }
  }
}

/**
 * Append-only JSONL logger. Disabled entirely when `enabled` is false.
 * Every write is wrapped so logging can never break a session.
 */
export class Logger {
  constructor(
    private readonly enabled: boolean,
    private readonly file: string,
    private readonly min: number,
    private readonly scope: string,
  ) {}

  withScope(scope: string): Logger {
    return new Logger(this.enabled, this.file, this.min, scope)
  }

  debug(msg: string, data?: unknown): void {
    this.write("debug", msg, data)
  }
  info(msg: string, data?: unknown): void {
    this.write("info", msg, data)
  }
  warn(msg: string, data?: unknown): void {
    this.write("warn", msg, data)
  }
  error(msg: string, data?: unknown): void {
    this.write("error", msg, data)
  }

  private write(level: LogLevel, msg: string, data?: unknown): void {
    if (!this.enabled || ORDER[level] < this.min) return
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      scope: this.scope,
      msg,
    }
    if (data !== undefined) record.data = safe(data)
    try {
      appendFileSync(this.file, JSON.stringify(record) + "\n")
    } catch {
      // never throw from logging
    }
    if (process.env.MODEL_ROUTER_STDERR === "1") {
      try {
        process.stderr.write(`[model-router:${this.scope}] ${level} ${msg}\n`)
      } catch {
        // ignore
      }
    }
  }
}

export function createLogger(cfg: LoggerConfig): Logger {
  if (cfg.enabled) {
    try {
      mkdirSync(dirname(cfg.file), { recursive: true })
    } catch {
      // ignore
    }
  }
  const root = new Logger(cfg.enabled, cfg.file, ORDER[cfg.level] ?? ORDER.info, "plugin")
  if (cfg.enabled) {
    root.info("logger.start", { file: cfg.file, level: cfg.level })
  }
  return root
}
