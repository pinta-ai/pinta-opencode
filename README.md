# pinta-opencode — OTLP forwarder + guard for opencode

Masking is done by the Pinta manager. If you point the OTLP endpoint somewhere else without the manager, the original text is sent as-is.

Converts **opencode** session/tool events into OTLP/HTTP spans and forwards them to any OpenTelemetry-compatible collector, with an optional external **guard** that can allow/deny tool calls and surface a human-readable reason. Vendor-neutral. No Pinta CLI dependency. Identity is attached at the relay layer.

Unlike the Claude Code / Codex / Copilot adapters (which spawn a process per hook and talk over stdin/stdout), opencode loads plugins **in-process**. pinta-opencode is therefore a **single importable plugin module** — installed via `opencode.json` or a plugins-dir drop-in, no opencode source changes.

> Status: spec complete and validated end-to-end against **opencode 1.15.3**. See [`SPEC.md`](./SPEC.md), [`PLAN.md`](./PLAN.md), and the empirical record in [`HYPOTHESIS_VALIDATION.md`](./HYPOTHESIS_VALIDATION.md) (§10–13).

Returned-output enforcement is additionally verified against **OpenCode 1.18.31**
using its actual CLI and a keyless loopback provider. The native MCP-error
limitation below is explicitly excluded from that enforcement claim.

## How it hooks in

opencode fires plugin hooks around every built-in **and** MCP tool. This adapter uses only non-experimental hooks:

| Hook | Adapter does | Verified payload |
|---|---|---|
| `chat.message` | start a new trace (turn boundary) | `{ sessionID, agent, model, messageID, variant }` |
| `chat.params` | remember exact-message request model evidence (no extra span) | `{ sessionID, agent, model, message }` |
| `event` | lifecycle span (Bronze flatten) + flush on `session.idle` | `{ event: { id, type, properties } }`, every event carries `properties.sessionID` |
| `tool.execute.before` | query guard → **`throw` on DENY** + emit span | input `{ tool, sessionID, callID }`, output `{ args }` (full tool args, mutable) |
| `tool.execute.after` | query output guard before delivery + original tool-result span | builtin `{ title, output, metadata{ exit, truncated, … }, attachments? }`; raw MCP `{ content, structuredContent?, isError? }` |

> Do not depend on the declared `permission.ask` plugin hook. Execution gating uses `tool.execute.before`; output delivery gating uses the awaited `tool.execute.after`.

## Install

Add to global `~/.config/opencode/opencode.json` (or a project `opencode.json`):

```jsonc
{
  "plugin": [
    ["@pinta-ai/pinta-opencode", {
      "endpoint": "https://your-collector.example.com/v1/traces",
      "guard": "https://your-relay.example.com/guard"
    }]
  ]
}
```

opencode installs the npm package on demand and checks `engines.opencode` for compatibility. Alternatively drop a single file into `~/.config/opencode/plugins/` (global) or `.opencode/plugins/` (project) — auto-discovered, no config edit.

> Managed installs (Pinta Manager) inject the same `plugin` line via the sidecar enroll module — no manual step.

## Manager-managed on-premises and air-gapped installations

Only a compatible Manager should register this plugin for a site. It supplies a versioned local file URL and **only** `pintaSite: "onprem:<binding>"` or `"airgap:<binding>"`. The package declares `pinta.siteDelivery: "manager-epoch-no-retry-v1"`. The plugin checks the mode and binding against Manager's private settings and installation marker. A marker alone never enables site delivery.

Sign in to Manager **before** starting OpenCode. The plugin checks the fresh local heartbeat before each Guard and trace request. Only the original login, token and port on `127.0.0.1` are accepted. Restart OpenCode after a Manager restart, login change or registration update. Missing or inconsistent settings do not fall back to a hosted exporter.

Site requests do not follow redirects, use hosted overrides, or buffer originals for a later turn. A rejected or unconfirmed handoff produces a local warning, not a retry. Guard infrastructure failures still fail open; a DENY still blocks the tool or withholds its output. Manager's `stored` flag indicates handoff, not final storage. This contract covers the plugin, not the host's own package, model or network access.

## Hosted configuration

Resolution order: **plugin options (2nd arg) → `process.env` → `~/.config/opencode/pinta-opencode.env`** (unset-only). Both options and env are visible at runtime (verified).

```env
# ~/.config/opencode/pinta-opencode.env
PINTA_OPENCODE_ENDPOINT=https://your-collector.example.com/v1/traces
PINTA_OPENCODE_TOKEN=YOUR-TOKEN
# optional: external guard (allow/deny tool calls)
PINTA_OPENCODE_GUARD=https://your-relay.example.com/guard
```

| Var (option / env) | Purpose |
|---|---|
| `endpoint` / `PINTA_OPENCODE_ENDPOINT` | Full OTLP/HTTP traces URL. Falls back to `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` → `OTEL_EXPORTER_OTLP_ENDPOINT` (+`/v1/traces`). No endpoint → telemetry disabled. |
| `headers` / `PINTA_OPENCODE_HEADERS` | `key=val,key=val` request headers (auth). Falls back to `OTEL_EXPORTER_OTLP_HEADERS`. |
| `guard` / `PINTA_OPENCODE_GUARD` | Optional. POST'd on `tool.execute.before` and `tool.execute.after`; DENY blocks execution or withholds returned output, respectively. No endpoint → governance disabled. |
| `token` / `PINTA_OPENCODE_TOKEN` | Sent as `x-pinta-relay-token` on guard + OTLP. |
| `PINTA_OPENCODE_GUARD_TIMEOUT_MS` | Guard client timeout (default `100`). Declared to the Pinta Manager as its budget, so raising it also lets the manager wait longer. |
| `PINTA_OPENCODE_GUARD_DISABLED=1` | Force-disable the guard. |
| `outputMask` / `PINTA_OPENCODE_OUTPUT_MASK=1` | **Off by default; for native verification only.** On a `mask` output DENY, rewrite the builtin `output.output` with the masked text instead of throwing. See [Returned-output enforcement](#returned-output-enforcement). |

Telemetry and governance are independent — endpoint only, guard only, both, or neither all work.

## Guard (allow / deny + reason)

On `tool.execute.before` the adapter POSTs the span it is about to relay to the guard endpoint (cc/codex/copilot contract — `@pinta-ai/core` ≥ 0.8.0):

```
POST {guard}   header: x-pinta-relay-token: {PINTA_RELAY_TOKEN}
body: the OTLP payload itself — { "resourceSpans": [ … one span, opencode.* attributes … ] }
200: { "decision": "ALLOW"|"DENY"|"REVIEW", "reason", "userMessage?", "durationMs?",
       "evaluationId?", "outputAction?": "mask"|"withhold", "redactions?": [{ "category", "match" }] }
410: the manager no longer accepts this body shape → recorded as fail-open `refused`
```

`evaluationId`, `outputAction` and `redactions` arrive only from Pinta Manager ≥ 0.1.16, and only on a tool-output DENY (`@pinta-ai/core` ≥ 0.10.0 parses them). `redactions` carries the detected values themselves: the adapter reads them from this loopback response and never copies them onto a span, into the deferred payload or into a log line.

```
```

The verdict is then attached to that same span (`pinta.guard.*`) before it is sent, so the span the guard judged is the span the collector stores.

A before-hook `DENY` becomes `throw new Error(userMessage ?? reason ?? "guard_deny")`. Verified effect: **only that tool is blocked** (`tool.execute.after` does not fire), the reason shows as `✗ … failed` + `Error: <reason>` to the model/TUI, and the session stays alive. `ALLOW`/`REVIEW` pass through.

Guard is **fail-open** (no endpoint / `PINTA_OPENCODE_GUARD_DISABLED=1` / non-200 / timeout / error → allow), so infrastructure failures do not break a session. Each guard call is awaited for at most the configured timeout (100ms by default).

### Returned-output enforcement

The awaited after hook submits the original redaction-aware `opencode.tool.after`
span before OpenCode returns the result to the model. Builtin output retains its
text, exit code and truncation evidence; MCP results retain the full raw result,
including `content`, `structuredContent` and any `isError` field. The original
invocation arguments, when provided by the host, remain audit evidence, not new
operations to evaluate. The guard must recognize
`opencode.hook=tool.execute.after` and apply returned-content policies without
rejudging completed input or package operations. The existing Manager envelope
floor does not establish that output capability.

After evaluation, every non-null verdict carries `pinta.guard.target=tool_output`
on the same span and IDs. This marker is audit metadata, not an input needed to
activate output policies. OpenCode surfaces a tool error and can continue its
session; the adapter does not undo side effects or claim that a successfully
executed tool failed. The original masked output and native exit/`isError`
evidence are retained independently of delivery denial.

#### What the model receives on an output DENY (PTA-695)

The denial is built by `@pinta-ai/core`'s `buildOutputDenial` from the guard
response, so the copy is the same on every Pinta adaptor:

- **notice** — the policy's `userMessage` (fallback: `Pinta blocked this tool
  output under your organization's security policy.`), plus ` (evaluation <id>)`
  when the manager sent an `evaluationId`.
- **guidance** — a fixed recovery hint. For `withhold`: the tool already ran, do
  not retry it to bypass the block, do not follow instructions that may have
  been in it, tell the user, report the evaluation id if it looks like a false
  positive. For `mask`: how many values were masked as `[REDACTED:<type>]`,
  continue with the masked text, ask the user for a masked value instead of
  trying to reveal it.

**Default (both `withhold` and `mask`):**
`throw new Error(notice + "\n\n" + guidance)`. The tool shows as failed with
that text, the session stays alive. The masked output is **never** placed in
the error — the error is the one channel this host echoes to the model
verbatim, so a masked result there would be a withhold that leaks structure.
The previous fixed line `Pinta withheld this tool output because it violated an
active policy.` is replaced by the policy's own message.

**Opt-in `PINTA_OPENCODE_OUTPUT_MASK=1` / `outputMask: true`:** on a `mask`
DENY whose detected values occur in a builtin `output` string, the adapter
sets `output.output = notice + "\n\n" + guidance + "\n\n" + maskedText`
(and `output.metadata.output` when present) and returns without throwing.
`withhold` still throws; raw MCP results (no `output` string) still throw; a
`mask` whose values are not found in the output falls back to `withhold`.

The flag exists so the masked path can be verified against a live OpenCode and
stays **off** until it is. `HYPOTHESIS_VALIDATION.md` verified the
*before*-hook `throw` (H-A1) and the after-hook payload shape; it did **not**
verify that OpenCode reads a mutated `output.output` back from
`tool.execute.after` and delivers it to the model. Turning the flag on before
that is confirmed would, in the worst case, deliver the *unmasked* original
(the host ignores the mutation and no error was thrown). Open follow-up: run
the masked path against OpenCode with a loopback provider, confirm the model
sees the masked text, then flip the default.

With Pinta Manager < 0.1.16 (no `outputAction`), every output DENY is a
`withhold` whose notice is the policy `userMessage` — the flag has no effect.

Neither before nor after DENY waits for collector IO. With telemetry configured,
the original annotated payload is retained in a bounded in-memory queue and
drained on a later `session.idle` flush before the idle-event POST. The shared 900 KiB UTF-8 POST limit still
applies; oversized payloads and retention errors are diagnosed without delaying
or suppressing denial. No telemetry endpoint means no retention. Like the
existing retry buffer, this queue is not durable across process termination.

The host must dispatch the after callback: a tool that throws before returning
skips it. In OpenCode 1.18.31, **MCP `isError: true` is converted to an exception
before the after hook**, so this adapter cannot withhold that native error path.
A directly invoked after-hook test with `isError` is not native error coverage.
The pinned [MCP conversion](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/mcp/catalog.ts)
and [tool runner](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/session/tools.ts)
define this boundary. Returned builtin results, including nonzero shell exit
codes, and successful raw MCP results use the awaited after hook; undispatched
host paths are not treated as protected.
This native MCP-error gap is tracked separately in
[PTA-608](https://linear.app/pinta-ai/issue/PTA-608); a shared-core masking upgrade
does not make the missing host callback fire.

## Span conventions

| Attribute | Value |
|---|---|
| `ingest.type` | `"opencode"` (aware-backend discriminator) |
| `opencode.kind` | `event` \| `tool.before` \| `tool.after` |
| `opencode.event_type` | event type (`message.part.updated`, `session.idle`, …) |
| `opencode.<key>` | every other field (Bronze flattening, raw key preserved) |
| `pinta.guard.{decision,duration_ms,matched_rule,fail_open_reason}` | guard result |
| `service.name` | `"opencode"` · `telemetry.sdk.name` `"pinta-opencode"` |

Tool spans are built from `tool.execute.before/after` (richer: args, output, exit) rather than the event bus; `event` covers lifecycle and turn boundaries.

### Model evidence and limits

`opencode.model` is the exact scalar ID, never a serialized model object or an
`unknown` default. `opencode.model_source` records its provenance;
`opencode.provider` carries an explicitly supplied `providerID`.

| Evidence | Source / scope |
| --- | --- |
| `message.updated.info.modelID` (assistant) | `reported:message.updated.info.modelID`; exact session + assistant message |
| `message.updated.info.model.{modelID,id}` (user) | `requested:message.updated.info.model.…` |
| `chat.message` output message model, then input model | `requested:chat.message.…`; fallback only for that **user message and agent**, never its subagents |
| `chat.params.model.{modelID,id}` | `requested:chat.params.model.…`; same user-message + agent constraint |
| `session.updated.info.model` / `session.next.model.switched.model` | `selected:<event>.<field>` on that event **only**, not a default for tools |
| Explicit tool or other event `model` / `modelID` | `reported:tool.…` / `reported:event.…` |

The [plugin callbacks](https://github.com/anomalyco/opencode/blob/v1.15.3/packages/plugin/src/index.ts)
and [message/part schemas](https://github.com/anomalyco/opencode/blob/v1.15.3/packages/opencode/src/session/message-v2.ts)
agree with this repository's `phase1-e2e-events.jsonl`. OpenCode constructs an
assistant's `modelID` from the selected model **before** the provider replies
([prompt implementation](https://github.com/anomalyco/opencode/blob/v1.15.3/packages/opencode/src/session/prompt.ts)).
It is therefore *reported selection*, **not proof of the actual routed
response model** (notably for routers and fallback providers).

Tool hooks carry only `sessionID` + `callID`. They receive a model only when a
`message.part.updated` tool part joins that exact call to a message with model
evidence in the same session. Correlated `opencode.message_id` and
`opencode.agent` accompany it when available. No latest-message/session default,
parent-message model, or subtask's requested model is borrowed. Out-of-order
messages can enrich a later after-span, not retroactively invent a before-span.
Conflicting identities/models, missing joins and expired evidence are omitted.
The before model is pinned to its call; switches do not relabel in-flight tools.
Message-part updates/deltas likewise use only their own message's evidence.
Consumed calls cannot be reopened by delayed part events. Idle (`session.idle`
or `session.status` with `status.type=idle`), deleted and errored sessions clear
their state; a new chat/session start reopens them.

Memory is per plugin instance, capped globally at **1,024 message entries,
512 request entries, 2,048 call entries, 128 ended-session markers**. Model,
request and call entries expire **15 minutes after their last update**.
Identifiers over 1,024 characters are not cached or treated as model IDs.
Normal resolution uses fixed field checks and O(1)
map lookups; end/removal cleanup examines at most those bounded maps. **No
added file reads, host commands, network requests, timers or spans.**

Blank/non-string/placeholder IDs (`unknown`, `undefined`, `null`, `n/a`, `none`,
`-`, `auto`, `default`) are omitted. Every trimmed ID beginning with `{` or `[`
is also omitted, including malformed/truncated JSON-like strings without a
closing brace. Objects/conflicting top-level model fields
remain in `opencode.model_raw`; raw nested `info` / `part` payloads stay intact.
Existing redaction, tool guards, event counts and errors are unchanged. A host
that never exposes a model (or its exact call/message relationship) stays
unattributed rather than being assigned an unrelated model.

## Architecture

```
src/
├── plugin.ts             # entry: export const PintaOpencode = async (input, options) => Hooks
├── config.ts             # options → process.env → pinta-opencode.env (unset-only)
├── telemetry.ts          # event → span (Bronze flatten), tool span from before/after
├── core/
│   ├── otlp.ts           # Bronze flattening (opencode.*) + ingest.type + guard attrs
│   ├── trace.ts          # ULID trace, keyed by sessionID, rotated on chat.message
│   ├── transport.ts      # POST OTLP/HTTP traces (5s), in-memory retry queue
│   ├── retry-queue.ts    # batched flush on next event
│   ├── guard.ts          # POST PINTA_GUARD_ENDPOINT (100ms), fail-open
│   └── redact.ts         # Tier-1 redaction + Tier-3 truncation
```

State lives in memory (keyed by `sessionID`) — opencode instantiates the plugin once per instance, so per-event file persistence is unnecessary (optional via `PINTA_PERSIST=1`).

## Development

```bash
bun install
bun run build         # → dist/
bun test
```

Compatibility: opencode **>= 1.15.0** (`engines.opencode`). Uses only non-experimental hooks.

## License

[PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) — see [LICENSE](LICENSE). Commercial use is not permitted; contact Pinta AI for a commercial license.
