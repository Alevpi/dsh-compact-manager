# dsh-compact-manager

A context-compaction manager for DSH with two independent engines: **model-based summarization** and **local mechanical folding**. Both manual and automatic compaction paths are supported.

- **Model compaction** produces a summary with a configured model. It supports official-summarizer-first rescue mode, direct model mode, and a second fallback model.
- **Mechanical folding** replaces older conversation history with compact cards locally. It makes no network request and consumes no model tokens. Original events remain in the append-only session log and can be traced by sequence number.
- **Ingress shaping** reduces oversized tool results before they are sent to the model, without rewriting an already-sent prefix.
- The folding algorithm is based on `dsh-ledger-compact`.

## Compaction strategy

The **engine** selects the path used for automatic compaction:

| Engine | Automatic compaction | Manual mechanical button | Manual model button |
|---|---|---|---|
| Mechanical | Local folding | Local folding | Model path |
| Model | Configured model strategy | Local folding | Configured model strategy |

The two manual buttons always keep their own meaning. **Manual model compaction never folds history**, even when the mechanical engine is selected or no model is configured. Mechanical folding is irreversible in the visible conversation surface, so it has its own confirmation.

### Model modes

- **Rescue mode** (`rescue`): try the official summarizer first. After the configured number of consecutive failures, hand over to fallback model 1.
- **Direct mode** (`direct`): use fallback model 1 immediately; the official summarizer is not called.
- If fallback model 1 fails, fallback model 2 is tried when configured.

Fallback happens inside the summary callback, within one compaction transaction. This avoids leaving partial transaction markers when a model fails. User cancellation never triggers another model request. Incomplete fallback configuration is rejected when saving, and duplicate fallback models are removed.

When the official summarizer is used, it follows DSH's own provider/model resolution order. If no compaction model is configured, the official path uses the current conversation model.

### Connectivity tests

The Model tab can send a real compaction-shaped request to each configured fallback model and report elapsed time, input/output tokens, and a summary preview. This is deliberately not a generic “hello” request: it tests the same purpose, system prompt, and transcript shape used by compaction.

Test sizes range from a small connectivity check to large transcript probes. Larger tests consume more tokens and can take considerably longer. A size that exceeds the model's declared context window is rejected before the request is sent.

## Settings

Open **Settings → Compaction Manager**. The page is divided into four tabs:

- **Automatic** — engine selection, automatic trigger ratio, headroom, retain ratio, and the resolved trigger point.
- **Model** — rescue/direct mode, failure threshold, fallback models, reasoning levels, and connectivity tests.
- **Mechanical** — ingress shaping, image handling, thresholds, pixel budget, savings ratio, and fold confirmation.
- **Status** — model and mechanical compaction counters, ingress diagnostics, and command help.

### Automatic saving

There is no Save button. Changes are debounced and saved automatically. Writes are serialized to avoid races. A rejected setting remains visible as an error instead of being presented as saved.

### Automatic trigger calculation

The Host resolves the actual trigger point. Conceptually:

```
message budget = context window - reserved output
trigger point  = min(context window × trigger ratio,
                     message budget - headroom)
retained text  = message budget × retain ratio
```

Headroom is an absolute token count, not a percentage. The page displays the resolved trigger point and which limit determines it. Disabling the override leaves the official `compaction-basic` settings in control.

## Manual controls

The native context popup contains two separate actions:

- **Manual model compaction** — follows the configured model strategy and never folds.
- **Manual mechanical folding** — replaces older history with compact cards locally, without a model request or token cost.

Mechanical folding asks for a second click by default. The confirmation can be disabled in settings.

## Mechanical folding and original history

Folding uses the same `compactSurfaceRegion` transaction as model compaction, including the standard start/summary/end markers and stability checks. Only the summary producer differs: `foldSummary` builds compact cards from replayed messages locally.

The visible folded history cannot be expanded through an undo action. The original events are not deleted: the session log is append-only, and the summary event records the sequence numbers it shadows. Read the session log and locate those sequence numbers to inspect the original content.

## Commands

```text
/compact-manager              # Fold once using the configured engine
/compact-manager ledger       # Force local mechanical folding
/compact-manager saviour      # Force model compaction
/compact-manager status       # Print current settings and availability
```

`mechanical` is also accepted as an alias for `ledger`.

## Installation

```bash
dsh plugin add dsh-compact-manager
```

Or link a local source checkout:

```bash
dsh plugin --profile <name> add link:/path/to/dsh-compact-manager
```

Do not uninstall `@deepseek-ai/dsh-compaction-basic`. This plugin wraps its live engine instance and relies on its transaction markers, surface operations, and stability checks.

## Development

Requires Node.js 24 or newer.

```bash
node tools/build-client.mjs
npm test
npm run probe
```

`lib/client.js` is generated. Edit `tools/client-app.js` and `tools/style.js`, then rebuild. CI rebuilds the client and checks that the generated file is up to date.

## Project layout

```
lib/
  index.js          Host entry: commands, HTTP routes, remote service, ingress hook
  config.js         Configuration schema
  controller.js     Strategy selection and compaction paths
  compact-core.js   Compaction transaction
  pressure.js       Token-meter adapter
  routes.js         Compaction route leases
  ledger/           Folding, ingress shaping, image handling, statistics
  client-vendor/    Vendored UI primitives
tools/              Client build and probes
test/               Unit tests
```

## License

MIT. Third-party code and original copyright notices are listed in `NOTICE`.
