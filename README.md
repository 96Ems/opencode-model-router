# opencode-model-router

Automatic **cheapest-capable model routing** plugin for [OpenCode V2](https://opencode.ai/v2/).

A single intermediate "router" model call decides, per task, which model should
handle the session — then re-evaluates on a turn budget or on demand from the
working model itself.

## How it works

```
prompt hook ──► router call (ctx.generate.text)
                     │  input : user question + context summary
                     │          + candidate models (price, limits, tools, optional family score)
                     │  output: { providerID, modelID, reason, turns, confidence }
                     ▼
              ctx.session.switchModel(...)
                     │
context hook ────────┤  counts model steps; re-routes when budget is exhausted
                     │
reroute tool ────────┘  the working model can force a re-evaluation (task got
                        harder → "up", simpler → "down", unsure → "auto")
```

## Features

- **One-call routing** — the router model receives the user request, a context
  summary, and the live candidate list with costs (`Model.Info.cost`), context
  limits and tool support.
- **Turn budget** — the router answers with `turns`: how many more model steps
  to run before re-evaluating. Bounded by `minBudget` / `maxBudget`.
- **Manual re-routing** — `tools.router.reroute({ direction, reason })` lets the
  working model escalate or downgrade itself.
- **Status tool** — `tools.router.route_status()` shows the current route.
- **User override detection** — if the effective model diverges from the routed
  one, routing pauses instead of fighting the user.
- **JSONL logging** — every decision and every caught error is appended to a
  dedicated log file; disable with `logging.enabled: false`.
- **No core changes** — pure plugin, hooks only, never breaks a session.

## Install

```jsonc
// opencode.jsonc
{
  "plugin": ["/absolute/path/to/opencode-model-router/src"]
}
```

> V2 requires plugin entries to be **directories** containing an `index.ts`.

## Configure

Option 1 — `~/.config/opencode/model-router.json` (recommended, works with a
string-form global install):

```json
{
  "enabled": true,
  "logging": { "enabled": true, "file": "~/.cache/opencode-model-router/model-router.log", "level": "debug" },
  "router": { "providerID": "opencode-go", "id": "deepseek-v4-flash" },
  "defaultBudget": 5,
  "minBudget": 5,
  "maxBudget": 10,
  "respectUserOverride": true
}
```

Option 2 — environment variables: `MODEL_ROUTER_ENABLED`, `MODEL_ROUTER_DRYRUN`,
`MODEL_ROUTER_ROUTER` (`provider/model`), `MODEL_ROUTER_LOG`, `MODEL_ROUTER_CONFIG`,
`MODEL_ROUTER_LOGGING`, `MODEL_ROUTER_STDERR=1` (mirror logs to stderr).

Precedence: env > plugin options > config file > defaults.

Optional quality hints per family (`scoresByFamily`) are passed to the router;
the router also relies on its own knowledge of model families, so scores are
optional.

## Roadmap / decisions

See [ADR-0001](ADR-0001-routage-automatique-des-modeles.md) for the architecture
decision record: design choices, trade-offs, and open points (notably the
immediate stop-and-resume via `session.interrupt`/`background`).

## Dev

```sh
bun build src/index.ts --target=bun   # syntax check
```

A self-contained test project lives in `testbed/` (run an isolated OpenCode
server there with `opencode run --standalone`).
