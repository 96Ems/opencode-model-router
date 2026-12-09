import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createResource, For, onCleanup } from "solid-js"
import { EFFORTS, type Candidate } from "./models.ts"
import { RouterRPC } from "./rpc.ts"
import { aggregate } from "./stats.ts"
import { cellLabel } from "./decision.ts"
import type { RouteState } from "./state.ts"

interface Snapshot {
  enabled?: boolean
  dryRun?: boolean
  referenceModel?: string
  referenceAvailable?: boolean
  state?: RouteState
  candidates?: Candidate[]
  denyCells?: string[]
  session?: ReturnType<typeof aggregate>
  week?: ReturnType<typeof aggregate>
  total?: ReturnType<typeof aggregate>
}

async function snapshot(context: Context, sessionID?: string, compact = false): Promise<Snapshot> {
  try {
    const response = await context.client.rpc(RouterRPC).snapshot({ ...(sessionID ? { sessionID } : {}), compact }, { location: context.location })
    return (response ?? {}) as Snapshot
  } catch {
    return {}
  }
}

export function badge(data: Snapshot): string {
  const state = data.state
  if (data.enabled === false) return "○ ROUTER OFF"
  if (!state) return "○ ROUTER · aucune requête"
  const mode = state.mode ?? "AUTO"
  let text = `${mode === "AUTO" ? "●" : "◐"} ${mode} · ${state.current?.id ?? "aucune requête"}`
  if (state.current?.id) text += `#${state.current.variant ?? "défaut"}`
  if (state.lastTransition && Date.now() - state.lastTransition.at < 60_000) text += " · ↻"
  return text
}

function Footer(props: { context: Context; sessionID?: string }) {
  const [data, { refetch }] = createResource(
    () => props.sessionID ?? "",
    (sessionID) => snapshot(props.context, sessionID || undefined, true),
  )
  const stop = props.context.data.listen(({ details }) => {
    if (details.type === "plugin.updated") {
      void refetch()
    }
  })
  onCleanup(stop)
  try {
    const unsubscribe = props.context.client.rpc(RouterRPC).events.on("changed", (event) => {
      const data = event.data as { sessionID?: string }
      if (data.sessionID === props.sessionID) {
        void refetch()
      }
    })
    onCleanup(unsubscribe)
  } catch {
    // The local UI can load before the server-side RPC.
  }
  return <text>{badge(data() ?? {})}</text>
}

function statusLines(data: Snapshot, sessionID?: string): string[] {
  const state = data.state
  return [
    badge(data),
    `Session : ${sessionID ?? "aucune"}`,
    `Agent : ${state?.agent ?? "—"}`,
    `Parent : ${cellLabel(state?.parentModel)}`,
    `Combinaison effective : ${cellLabel(state?.current)}`,
    `Combinaison choisie : ${cellLabel(state?.selected)}`,
    `Raison : ${state?.reason || "—"}`,
    `Confiance : ${state?.decision?.confidence?.toFixed(2) ?? "—"}`,
    `Budget : ${state?.used ?? 0} / ${state?.budget ?? "—"}`,
    `Cache lu : ${data.session?.cacheRead ?? 0} tokens`,
    `Dernière transition : ${state?.lastTransition ? `${state.lastTransition.from} → ${state.lastTransition.to} · ${new Date(state.lastTransition.at).toLocaleTimeString()}` : "—"}`,
    "Dernières décisions",
    ...(state?.history ?? []).slice(-5).map((entry) => `${entry.trigger ?? "—"}: ${entry.from ?? "—"} → ${entry.to ?? "—"} · ${entry.reason ?? "—"}`),
  ]
}

function statsLines(data: Snapshot): string[] {
  const lines: string[] = []
  for (const [title, section] of [
    ["Session courante", data.session],
    ["Sept derniers jours", data.week],
    ["Total depuis l’installation", data.total],
  ] as const) {
    const stats = section ?? aggregate([])
    const cells = Object.entries(stats.cells)
    const economical = cells.filter(([, cell]) => cell.priced > 0)
      .sort((a, b) => a[1].cost / a[1].priced - b[1].cost / b[1].priced)[0]
    lines.push(
      title,
      `${stats.requests} requêtes · ${stats.steps} étapes`,
      `Entrée nouvelle ${stats.input} · cache ${stats.cacheRead} (${(100 * stats.cacheRate).toFixed(1)} %)`,
      `Sortie ${stats.output} · raisonnement ${stats.reasoning}`,
      `Modèles : ${stats.models.join(", ") || "—"}`,
      `Variantes : ${stats.variants.join(", ") || "—"}`,
      `Coût OpenCode : ${stats.cost > 0 ? `${stats.cost.toFixed(5)} $` : "0 $ remonté, économie inconnue"}`,
      `Changements : ${stats.changes} (${stats.modelChanges} modèle, ${stats.variantChanges} variante)`,
      `Appels du routeur : ${stats.routerObserved ? `${stats.routerCost.toFixed(5)} $` : "coût non exposé"}`,
      `Cellules : ${cells.sort((a, b) => b[1].uses - a[1].uses).slice(0, 3).map(([key, cell]) => `${key} (${cell.uses})`).join(", ") || "—"}`,
      `Coût moyen observé le plus faible (étapes tarifées) : ${economical?.[0] ?? "indisponible"}`,
      `Mode routé : ${stats.routedInput} nouveaux, ${stats.routedCache} cache, ${stats.routedOutput} sortie, ${stats.routedReasoning} raisonnement`,
      data.referenceAvailable && stats.requests
        ? `Cache stable estimé : ${stats.routedCache + stats.estimatedMiss} · différence estimée : ${stats.estimatedMiss}`
        : "Cache stable estimé : indisponible pour cette période ou ce modèle de référence",
      `Changements de modèle évités : ${stats.avoided}`,
      "",
    )
  }
  lines.push(
    `Référence : ${data.referenceModel ?? "openai/gpt-6.2-sol"}`,
    "Le scénario sans routeur n’est pas exécuté en parallèle.",
    "Cache réutilisé ≠ tokens économisés ≠ économie financière.",
    "Avec un abonnement ChatGPT, OpenCode peut remonter 0 $.",
  )
  return lines
}

function Matrix(props: { data: Snapshot }) {
  const candidates = props.data.candidates ?? []
  const denied = new Set(props.data.denyCells ?? [])
  return (
    <box flexDirection="column">
      <text>{"Modèle".padEnd(23) + EFFORTS.map((effort) => effort.padEnd(7)).join("") + "défaut"}</text>
      <For each={candidates} fallback={<text>Catalogue vide</text>}>
        {(model) => (
          <box flexDirection="row">
            <text>{model.id.padEnd(23)}</text>
            <For each={[...EFFORTS, "default"]}>
              {(effort) => {
                const available = effort === "default" || model.variants.includes(effort)
                const blocked = denied.has(`${model.providerID}/${model.id}#${effort}`)
                const cell = props.data.total?.cells?.[`${model.providerID}/${model.id}#${effort}`]
                const uses = cell?.uses ?? 0
                let color = "gray"
                let symbol = "–"
                if (available && blocked) {
                  color = "red"
                  symbol = "×"
                } else if (available) {
                  color = "yellow"
                  if (cell && cell.errors >= 2 && cell.errors / uses >= 0.3) {
                    color = "red"
                  } else if (cell && uses >= 5 && cell.successes / uses >= 0.8) {
                    color = "green"
                  }
                  symbol = uses ? `✓${uses}` : "✓"
                }
                return <text fg={color}>{symbol.padEnd(7)}</text>
              }}
            </For>
          </box>
        )}
      </For>
      <text>Configurer les cases : /router-matrix-config (sélectionner une case pour la basculer)</text>
      <text>Cellules observées : usages · succès · tokens · cache · coût · agents · date · score appris</text>
      <For each={Object.entries(props.data.total?.cells ?? {})}>
        {([key, cell]) => <text>{`${key} : ${cell.uses} · ${Math.round(100 * cell.successes / cell.uses)} % · ${Math.round(cell.tokens / cell.uses)} · ${Math.round(cell.cache / cell.uses)} · ${cell.priced ? `${(cell.cost / cell.priced).toFixed(5)} $` : "—"} · ${cell.agents.length} · ${new Date(cell.last).toLocaleDateString()} · ${props.data.total?.learned?.[key]?.toFixed(3) ?? "—"}`}</text>}
      </For>
    </box>
  )
}

export default Plugin.define({
  id: "model-router",
  setup(context) {
    const commands = ["status", "stats", "matrix", "reroute"] as const
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "router.matrix-config",
        title: "Router matrix configuration",
        palette: true,
        slash: { name: "router-matrix-config" },
        async run() {
          while (true) {
            const data = await snapshot(context)
            const options = (data.candidates ?? []).flatMap((model) => {
              const variants = [...model.variants, "default"]
              return variants.map((variant) => {
                const key = `${model.providerID}/${model.id}#${variant}`
                let description = "Autorisée · sélectionner pour bloquer"
                if (data.denyCells?.includes(key)) {
                  description = "Bloquée · sélectionner pour autoriser"
                }
                return { title: `${model.id} #${variant}`, value: key, description }
              })
            })
            if (!options.length) {
              context.ui.toast.show({ message: "Aucune cellule disponible" })
              return
            }
            const key = await context.ui.dialog.select({ title: "Router · autoriser/bloquer une case", options })
            if (!key) {
              return
            }
            try {
              const result = await context.client.rpc(RouterRPC).toggleCell({ key }, { location: context.location }) as { denied: boolean }
              let status = "autorisée"
              if (result.denied) {
                status = "bloquée"
              }
              context.ui.toast.show({ message: `${key} : ${status}` })
            } catch {
              context.ui.toast.show({ message: "Impossible de modifier la matrice" })
              return
            }
          }
        },
      }],
    }))
    context.ui.slot({ append: "home.footer.status", render: () => <Footer context={context} /> })
    context.ui.slot({
      append: "prompt.footer.status",
      render: (props) => <Footer context={context} sessionID={props.sessionID} />,
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: commands.map((name) => ({
        id: `router.${name}`,
        title: `Router ${name}`,
        palette: true,
        slash: { name: `router-${name}` },
        async run() {
          const route = context.ui.router.current()
          const sessionID = route.type === "session" ? route.sessionID : undefined
          if (name === "reroute") {
            if (!sessionID) {
              context.ui.toast.show({ message: "Aucune session sélectionnée" })
              return
            }
            try {
              const result = await context.client.rpc(RouterRPC).reroute({ sessionID }, { location: context.location }) as { enabled: boolean }
              context.ui.toast.show({ message: result.enabled ? "Routage réactivé à la prochaine requête" : "Routeur désactivé" })
            } catch {
              context.ui.toast.show({ message: "Routeur indisponible" })
            }
            return
          }
          const data = await snapshot(context, sessionID)
          let lines = statusLines(data, sessionID)
          if (name === "stats") lines = statsLines(data)
          context.ui.dialog.show(() => (
            <box padding={1} flexDirection="column">
              <text>{`Router · ${name}`}</text>
              <scrollbox maxHeight={28}>
                {name === "matrix" ? <Matrix data={data} /> : <For each={lines}>{(line) => <text>{line}</text>}</For>}
              </scrollbox>
            </box>
          ))
          context.ui.dialog.set({ size: "large", centered: true })
        },
      })),
    }))
  },
})
