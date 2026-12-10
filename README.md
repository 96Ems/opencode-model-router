# opencode-model-router

Routeur adaptatif modèle + variante pour OpenCode **2.5.0**. Le même plugin fournit le routage, les statistiques et les panneaux TUI.

## Installation locale

Dans le dépôt du plugin, `npm ci`, puis référence le dossier **racine** dans `opencode.json(c)` :

```jsonc
{
  "plugins": [{
    "package": "/chemin/absolu/opencode-model-router",
    "options": {
      "minBudget": 3,
      "defaultBudget": 5,
      "maxBudget": 8,
      "referenceModel": "openai/gpt-6.2-sol"
    }
  }]
}
```

Le serveur et la TUI se chargent depuis cette seule entrée. OpenAI doit déjà être disponible dans OpenCode. Aucun changement de cœur ou de protocole HTTP n’est requis. **Ne charge pas Gearbox en parallèle** : retire son entrée de `plugins` et garde uniquement `opencode-model-router` pour éviter deux routeurs qui se disputent le modèle et la variante.

Les options `enabled`, `dryRun`, `allowlist`, `denylist`, `denyCells`, `routeAgents`, `respectUserOverride`, `rearmOnNewPrompt`, `includeRerouteTool` et `scoresByFamily` restent disponibles. Le fichier `~/.config/opencode/model-router.json` reste pris en charge ; les options du plugin prennent le dessus. `dryRun` montre une proposition dans le statut sans modifier la requête.

Pour bloquer seulement certaines combinaisons automatiques, sans retirer le modèle :

```jsonc
{
  "denyCells": ["openai/gpt-6-astra#xhigh", "openai/gpt-6-sol#xhigh"]
}
```

`/router-matrix` affiche les cases bloquées (`×`) et `/router-matrix-config` permet de les autoriser ou bloquer par sélection dans la TUI. Les changements faits depuis la TUI sont persistés dans le stockage local du plugin et remplacent la liste `denyCells` du JSON pour cette installation (même après redémarrage). L'interface refuse de retirer le dernier modèle routable ; ne bloque pas *toutes* les cellules avec le JSON non plus, car OpenCode peut alors conserver son modèle initial. Les autres variantes d'Astra restent disponibles ; les demandes manuelles explicites de modèle/variante ne sont pas filtrées. Un routage automatique déjà sélectionné est réévalué lors de la prochaine résolution, mais une requête en cours n'est pas interrompue.

## Routage

OpenCode renseigne le catalogue (`model.list().data`, `variants[].id`). Une décision est liée à une cellule réellement présente. Une variante explicite est reportée vers le niveau le plus proche si nécessaire, avec préférence au niveau inférieur en cas d’égalité. Un modèle sans variante reçoit son réglage par défaut ; `variant: null` dans la décision signifie qu’aucun ID de variante n’est transmis à OpenCode.

Le classifieur local combine le prompt, le contexte récent, la difficulté et le nom de l’agent. Un classifieur OpenAI facultatif peut être configuré avec `router: { "providerID": "openai", "id": "…" }` ; par défaut aucun appel supplémentaire n’est effectué. La boucle primaire utilise `experimental.model.resolve` pour changer la **requête effective**, sans modifier la sélection persistée par OpenCode. Le parent fournit le plafond de capacité du sous-agent ; `allowAboveParent: true` le lève explicitement.

La logique d’effort est intégrée à ce plugin : faible pour une recherche simple, médium pour une édition, élevé pour un debug multi-fichiers, très élevé pour concevoir une architecture. **La planification et l’exécution sont séparées** : `conçois/planifie l’architecture` peut utiliser Astra et `xhigh`; `implémente/refactor cette architecture` est limité aux modèles au plus équivalents à `gpt-6.2-sol`, avec `medium` comme effort visé. Le nom métier « planning » n'est pas une instruction de planification ; `xhigh` automatique demande une classification d'architecture planifiée, de difficulté élevée et suffisamment confiante. Les suivis courts réutilisent la cellule courante sans appel de classification supplémentaire. `none` peut être choisi quand OpenCode l’expose et qu’un raisonnement supplémentaire n’est pas nécessaire.

Le score combine une pénalité si la qualité estimée est insuffisante, l’écart à l’effort visé, la capacité et le prix relatifs, la stabilité de la cellule et l’historique local. Un écart marginal est absorbé par le coût du changement. Ce coût augmente avec les tokens relus, la taille du contexte et les transitions récentes. Un changement de variante est moins pénalisé qu’un changement de modèle. Une hausse nette de difficulté réduit cette pénalité. Les tâches similaires ou incertaines conservent normalement la cellule et le budget restant. L’historique intervient après au moins cinq étapes évaluables réparties sur au moins 24 heures pour le même triplet tâche, agent, cellule. Le succès est celui de l’étape OpenCode, pas une mesure de la qualité métier.

Les sélections manuelles et les demandes comme `utilise GPT-6.2 Sol` ou `utilise high` sont persistantes. `/router-reroute` (commande `router.reroute`) relance le routage. Le tool `router.reroute` permet au modèle de réévaluer une route automatique sans annuler un override humain. `rearmOnNewPrompt` réarme une pause technique sur le prompt suivant. Le tool `router.route_status` reste disponible.

## TUI et mesures

- `/router-status` : état, cellule effective, proposition, agent, parent, budget, cache et dernières décisions.
- `/router-stats` : session, sept derniers jours, total et scénario indicatif à modèle stable.
- `/router-matrix` : niveaux exposés par modèle, observations et score appris.

Les requêtes et étapes comptent les étapes primaires observées ; les nouvelles tentatives réseau et les appels auxiliaires ne sont pas comptés séparément. OpenCode remonte les tokens d’entrée nouveaux, le cache lu ou écrit, les tokens de sortie et de raisonnement, et le coût de l’étape. Le coût d’un classifieur configuré est indisponible sur l’API `generate.text` de la version 2.5.0.

Le scénario stable est une **estimation** : pour un changement automatique de modèle, il considère la baisse de cache lu entre les deux étapes comme potentiellement évitable. Le modèle de référence est configurable, sans rejeu sur ce modèle ; le scénario suppose un contexte et une politique de cache comparables. L’estimation ne mesure ni les tokens réellement économisés ni une économie financière. Un abonnement ChatGPT peut remonter `0 $` ; le plugin ne présente alors pas d’économie en dollars.

Les statistiques et décisions restent dans le stockage local du plugin. Les prompts ne sont pas enregistrés par le routeur.

## Vérification

```sh
npm test
npm run typecheck
python3 tests/tui-smoke.py  # OpenCode 2.5.0 et pexpect ; serveur de modèles factice sur localhost
```

[ADR historique](ADR-0001-routage-automatique-des-modeles.md) : décrit le routeur précédent, avant le routage par cellule et le hook de résolution.
