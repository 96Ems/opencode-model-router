# ADR-0001 — Routage automatique des modèles dans un plugin OpenCode V2

- **Statut** : Accepté (direction), avec points à valider par spike
- **Date** : 2026-10-03
- **Portée** : plugin OpenCode V2 `model-router`
- **Décideur** : Emeric Clement
- **Sources de vérité** : doc OpenCode V2 (`https://opencode.ai/v2/docs/build/plugins`) et types de `@opencode/plugin@2.0.22`, `@opencode/schema@2.0.22`, `@opencode/client@2.0.22`.

## 1. Contexte

On veut qu'OpenCode choisisse automatiquement le modèle le **moins cher capable** de
traiter une tâche, et qu'il re-évalue ce choix en cours de route. L'idée initiale :

1. Un **appel unique** à un modèle « routeur » intermédiaire, qui reçoit :
   - la question de l'utilisateur,
   - un résumé du contexte,
   - la liste des modèles candidats avec performance et prix.
2. Le routeur renvoie : **quel modèle utiliser**, **pourquoi**, et **combien de tours**
   avant de redemander.
3. Le modèle qui travaille (« modèle routé ») dispose d'un **tool** pour redemander
   manuellement un routage s'il estime que la tâche devient trop simple ou trop difficile.
4. L'utilisateur peut toujours **reprendre la main**.

## 2. Décisions

### D-1 — Implémentation en plugin V2, sans toucher au cœur

Le plugin vit dans `.opencode/plugins/model-router/` (ou en package `opencode-model-router`).
Il n'altère pas la boucle agent : il s'y branche via les hooks V2. Primitives retenues :

| Besoin | Primitive V2 |
|---|---|
| Route initiale | `ctx.session.hook("prompt", …)` — s'exécute **avant la résolution du modèle** |
| Route périodique / re-route | `ctx.session.hook("context", …)` — s'exécute à chaque step de la boucle |
| Appel routeur isolé | `ctx.generate.text({ model, prompt })` |
| Changement de modèle | `ctx.session.switchModel({ sessionID, model })` |
| État par session | `ctx.storage.get/set` |
| Tool de re-routage | `ctx.tool.transform(editor.add(…))` — `ToolContext.sessionID` disponible |
| Liste & prix des modèles | `ctx.model.list()` + `Model.Info.cost` / `limit.context` / `capabilities.tools` |

**Conséquence** : rien n'est patché dans OpenCode ; le plugin est portable et désactivable.

### D-2 — Le routeur répond en JSON, pas via un tool call

`ctx.generate.text` **n'invoque pas les tools** et ne crée ni session ni historique.
Le « retour via un appel de tool » de l'idée initiale est donc réalisé par une **sortie
JSON contrainte** :

```json
{ "providerID": "anthropic", "modelID": "claude-haiku-4-5", "reason": "…", "turns": 4, "confidence": 0.8 }
```

Si un jour on veut un vrai tool call, l'alternative est un sous-agent caché
(`ctx.agent.transform`, `mode: "subagent"`, `hidden: true`) appelé via une session
dédiée — plus lourd et à ne considérer qu'en cas de besoin réel.

### D-3 — Le routeur est une requête auxiliaire, à l'image de `title`

Le routeur n'est pas un `kind` de requête de session : la V2 n'autorise pas les plugins à
en ajouter. On l'implémente donc comme les requêtes auxiliaires existantes
(`title`, `compaction`) : un appel modèle isolé via `ctx.generate.text`. Le plugin peut
optionnellement exposer un sous-agent « routing » caché pour la lisibilité, mais la
décision par défaut est l'appel direct.

### D-4 — Score de performance : connaissance du routeur d'abord, table externe en secours

`Model.Info` ne contient **aucun score de performance** (uniquement `cost`, `limit`,
`capabilities`, `status`, `family`, `time.released`).

Décision :

- **Primaire** : ne pas maintenir de table de scores obligatoire. Fournir au routeur les
  prix et capacités, et lui demander de s'appuyer sur **sa propre connaissance des
  familles de modèles** pour juger la qualité.
- **Secours / affinage** : option `scores` dans les options du plugin, renseignée par
  **famille de modèles** (et surchargeable par modèle), alimentée manuellement ou via un
  fetch mis en cache (`ctx.storage` + `reload()`). Sources envisagées : Artificial
  Analysis, LMArena, models.dev.
- Le score reste **optionnel** : le plugin fonctionne sans lui, mais il est recommandé
  pour la reproductibilité du routage.

### D-5 — Re-routage explicite : stopper la boucle puis relancer avec le nouveau modèle

Le hook `context` expose `event.model` en **lecture seule** : on ne peut pas changer le
modèle de l'appel courant depuis ce hook. `switchModel` ne s'applique qu'aux requêtes
**suivantes**. Plutôt que de compter sur cet effet différé, la décision est de
**forcer l'arrêt de la boucle en cours, changer le modèle, puis relancer** :

1. Le re-route est détecté (budget épuisé, nouveau prompt, ou `pending` posé par le tool).
2. On calcule la nouvelle route (appel routeur).
3. `ctx.session.switchModel({ sessionID, model })`.
4. On arrête/reprend l'exécution via `ctx.session.interrupt(…)` (voir point ouvert PO-1).
5. On relance la génération avec le nouveau modèle.

Ce comportement est central : on ne dépend pas du timing « subsequent request » du hook.

### D-6 — Override utilisateur toujours prioritaire

Si le modèle effectivement utilisé diffère de la route posée par le plugin (changement
manuel de l'utilisateur), le plugin **suspend son routage** et ne se réactive que sur un
nouveau prompt explicite ou une commande dédiée. Le plugin ne se bat jamais contre
l'utilisateur.

### D-7 — Budget de tours piloté par le routeur

Le routeur renvoie `turns` (nombre de steps avant de redemander). `context` sert de
compteur : à chaque step, `used++` ; quand `used >= budget` ou qu'un re-route est
`pending`, on redemande au routeur. Bornes de sécurité `defaultBudget` / `maxBudget` dans
la config pour éviter les budgets absurdes.

### D-8 — Périmètre

- Le routage ne concerne que la boucle principale (`context`). `title` et `compaction`
  ont leurs propres hooks et ne sont pas routés.
- Filtres candidats : `enabled`, `status === "active"`, allowlist/denylist, et pour les
  tâches agentiques `capabilities.tools === true` (sinon le tool `reroute` est indisponible).
- Les modèles sans tools peuvent être routés, mais perdent le re-routage manuel.

## 3. État par session (modèle de données)

```ts
type RouteState = {
  current: { providerID: string; id: string }
  reason: string
  budget: number   // tours avant re-route
  used: number     // steps écoulés depuis la route
  paused: boolean  // override utilisateur actif
  pending?: { direction: "up" | "down" | "auto"; hint: string }
}
```

Clé de stockage : `route:<sessionID>`.

## 4. Conséquences

- **Latence** : l'appel routeur est sur le chemin critique (initial et à chaque re-route).
  Utiliser un petit modèle rapide et des budgets > 1.
- **Coût** : le routeur consomme des tokens ; à pondérer par rapport à l'économie visée.
- **Robustesse** : parsing JSON tolérant, fallback sur le modèle courant si la réponse est
  invalide.
- **Pas de récursion** : `ctx.generate.text` déclenche le hook `generate`, pas `context`,
  donc pas de boucle de routage infinie.
- **Désactivable** : aucune modification du cœur OpenCode.

## 5. Alternatives écartées

- **Réécriture du corps HTTP** via `http.request` pour forcer le modèle de l'appel
  courant : fragile et spécifique au provider. Écarté.
- **Table de scores exhaustive obligatoire** : coûteuse à maintenir et redondante avec la
  connaissance des modèles. Écartée au profit de D-4.
- **Tool call pour la réponse du routeur** : impossible avec `ctx.generate.text`.
  Écarté au profit du JSON (D-2).
- **`switchModel` seul, sans arrêt explicite** : dépend du timing « subsequent request »
  et ne garantit pas un re-route net. Écarté au profit de D-5.

## 6. Points ouverts (à valider par spike)

- **PO-1 — API d'interruption** : les types `@opencode/client@2.0.22` définissent
  `SessionInterruptInput = { sessionID; resume?: boolean }`, alors que la doc V2 montre
  `interrupt({ sessionID, continue: false })`. Le bon champ est probablement `resume`.
  Vérifier la sémantique exacte de `resume` (arrêt + reprise ?) avant d'implémenter D-5.
- **PO-2 — Timing de `switchModel`** : confirmer empiriquement l'effet depuis le hook
  `prompt` (première requête) et depuis le hook `context` (step suivant), même si D-5
  réduit la dépendance à ce comportement.
- **PO-3 — `ctx.session.background`** : `SessionBackgroundInput` existe dans les types ;
  évaluer s'il est plus adapté que `interrupt(resume)` pour relancer proprement.
- **PO-4 — Source de scores** : choisir la source externe (si retenue) et sa fréquence de
  rafraîchissement.
- **PO-5 — Définition d'un « tour »** : step modèle (disponible dans `context`) vs tour
  utilisateur. À trancher dans la config.

## 7. Config cible (indicatif)

```jsonc
{
  "plugins": [{
    "package": "opencode-model-router",
    "options": {
      "router": { "providerID": "openai", "id": "gpt-5-mini" },
      "defaultBudget": 3,
      "maxBudget": 10,
      "minQuality": 0.7,
      "scoresByFamily": { "claude-opus": 0.95, "gpt-5": 0.9, "claude-haiku": 0.6 },
      "allowlist": [], "denylist": [],
      "routeAgents": ["build"],
      "respectUserOverride": true
    }
  }]
}
```
