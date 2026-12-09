/**
 * trace_outbox: what happened, in the shape an export can carry.
 *
 * One row per ended span, appended where the work commits, drained on the
 * alarm pass — the same transport the usage ledger uses
 * (src/usage/outbox.ts), because that shape has already answered "the object
 * was evicted mid-send" and "the same pass ran twice": a row's identity is
 * (tenant, agent, seq), seq is AUTOINCREMENT and never reused, so a retried
 * batch is recognizable downstream without anyone bookkeeping sends.
 *
 * What a row means, settled in the trace design (docs live with the plan;
 * #o11y 2026-09-22): only ENDED spans are written — an open call has no row
 * here, it has its live surface (unanswered pi_model_jobs, activity.live,
 * parked approvals). A row without its span id is an orphan by definition —
 * the seam that produced it has a bug — so append drops it rather than store
 * it; the drop is the visible half of that contract, the seams' join tests
 * are the other half.
 *
 * `status` is what the seam said, verbatim (an operation status, a
 * stopReason, an inbound outcome); `verdict` is the normalized reading of it,
 * decided HERE at append time, both written in the same row. The raw value
 * never changes; the normalizing rule will — that is why the normalized form
 * is stored, not recomputed by every reader (the rawStopReason/stopReason
 * precedent in src/model/pi-bridge.ts).
 *
 * Two kinds of silence are documented, not accidental: a live container has
 * no row (no observable close event exists to end its span), and a stall has
 * no row (no detector exists yet) — "no row" must not be read as "nothing
 * happened" for either.
 */
import { logEvent } from "../core/log.ts";
import type { SqlHost } from "../store/pi-storage.ts";

type Sql = SqlHost["sql"];

const TABLE = "CREATE TABLE IF NOT EXISTS trace_outbox(" +
  "seq INTEGER PRIMARY KEY AUTOINCREMENT, " +
  "at INTEGER NOT NULL, " +
  "tenant_id TEXT NOT NULL, " +
  "agent_id TEXT NOT NULL, " +
  "kind TEXT NOT NULL, " +
  "span_id TEXT NOT NULL, " +
  "parent_id TEXT, " +
  "status TEXT NOT NULL, " +
  "verdict TEXT NOT NULL, " +
  "ms INTEGER, " +
  "attrs TEXT NOT NULL)";

// `turn.stop` is a turn ended from outside (an operator, the provider, a delete: cf/src/runtime.ts `stopTurn`); activity
// reads it as the turn's BridgeFatal, with who stopped it in its errorClass, and status as `error`. `js.run` is one
// run_js program's stretch, how it ended and its error code (cf/src/runtime.ts `#turnTools`); activity and status skip
// it, as a mount call inside it has its own row.
// `mount.seeded` is one catalogue entry's outcome on one agent (src/store/seed-record.ts): written when the outcome
// changes, in the transaction that adds the mount when there is one. Activity and status skip it (their `default`).
// `harness.open` is one harness built for one conversation, with why (src/runtime/harness-open.ts); a reuse has none.
// `rebuild.decision` is a context rebuild decided (a wake's shadow prediction, the engine's own compaction, or the
// overflow backstop's rebuild) and `rebuild.outcome` the first call after it, measured (src/runtime/rebuild.ts);
// `rebuild.behaviour` what the agent did on the run after an idle rebuild (src/runtime/rebuild-behaviour.ts);
// `session.needs_reset` a conversation the overflow backstop gave up on (src/runtime/overflow-backstop.ts). Activity
// and status skip all four.
// `turn.timing` is one turn of a pi085 conversation, its wall time split into points (src/runtime/turn-timing.ts),
// written when the turn ends. Activity and status skip it.
// `turn.end_unrecorded` is a pass that could not read (`stage: read`) or write down (`stage: record`) the main
// conversation's turn ends (cf/src/runtime.ts `#turnEndsUnrecorded`, #1021): `attrs.error_class` the error's class,
// never its message. The pass goes on without them, so no `afterTurn` is told of those ends. Activity and status skip it.
// `import.hold` is an agent's wait for its workspace import ending (src/store/workspace-import.ts): `import` when the
// import lifted it, `valve` when no import came in time and it lifted on its own. Activity and status skip it.
// `model.prewarm` is the prompt-cache prewarm after an import (src/runtime/prewarm.ts): `warmed`, `skipped` or
// `failed`, with its tokens. Activity and status skip it.
// `tool.refused` is one host call refused before an operation existed, by the gateway, by run_js or by the executor
// running a program (`toolRefusedRow`, src/trace/seams.ts): `status` the refusal's code, `attrs` the name the caller
// wrote, the code, who refused it and whether a program made the call; never its arguments. A call refused after its
// operation was recorded (a policy's denial) has its `tool.call` row instead. Activity and status skip it.
// `model.attempt` is one queued model call's attempt that failed and was sent back to the queue (cf/src/model-queue.ts,
// `modelAttemptRow` in src/trace/seams.ts): its span the job, `attrs` the delivery number, the step that failed, the
// outcome as an HTTP status, a timeout or an error's class, and the provider's time; never the error's text. The job's
// `model.call` row still closes it. Activity and status skip it.
// `agent.ready` is a provisioned agent ready before its first turn, once per agent (src/runtime/ready.ts): its status
// is `online`, a status-only activity event.
// `mount.settings` is an operator's in-place change of a mount's settings (`PATCH /admin/mounts`, cf/src/runtime.ts
// `updateMountSettings`): `attrs` the alias, the plugin and the keys that changed. Activity and status skip it.
// `subagent.turn` is one turn of a subagent ending (src/runtime/subagents.ts, cf/src/runtime.ts `#reportSubagents`): its
// span the child's session, its parent the tool call that sent the turn, `status` done, failed, cancelled; `attrs` the
// session that started it. The child's own `model.call` and `tool.call` rows name its session. Activity and status skip it.
// `subagent.start` is a child's turn beginning (cf/src/runtime.ts `#sendToAgent`, a background wake): span the child,
// parent the tool call that sent it (none for a wake), `attrs` the session that started it, the turn, and `how` (`spawn`,
// `follow_up`, `wake`). Ids and counts only, never the task. Activity and status skip it unless SUBAGENT_ACTIVITY is on.
// `subagent.model_changed` is a child's calls moving to another model since its spawn (a pin or a picker switch set
// since, cf/src/runtime.ts `takeJob`): span the child, `attrs` from, to and why. Activity and status skip it.
// `github.refresh` is one outcome of renewing an expiring GitHub token (cf/src/github-refresh.ts), the same outcomes
// as its `github.refresh` log line: `status` the outcome (`rotated`, `adopted`, `broken`, `unavailable`, `store-failed`,
// `kept-unstored`, `interrupted-before`, `propagate-failed`), `attrs` only ids and fixed codes (`scope`, `connectorId`,
// `mount`, `why`, `attempt`, `stored`, `reasonCode`), never a token or GitHub's own words. It is here because an object's
// log lines can be dropped from Workers Logs (docs/runbook.md) and this export is what is left. Activity and status skip it.
// `github.refresh_skipped` is a renewal that did not write because the mount's reference names a key that is not its
// own (cf/src/runtime.ts `#renewalSkipped`): `status` `skipped`, `attrs` the mount's alias, `why` (`adopt`,
// `reconnect`, `rejected`) and `reasonCode` (`mount_key_foreign:shared`, `mount_key_foreign:not_a_mount_key`), never
// the key's name. Not forwarded: it is on neither lane. Activity and status skip it.
// Once configured it is forwarded outside the account as fixed columns (cf/src/trace-forward.ts, its own lane); so are
// model.call, model.attempt, tool.call, tool.refused, turn.timing, turn.stop, turn.end_unrecorded, rebuild.outcome,
// raft.assistant_wake, raft.assistant_notify, raft.assistant_check, raft.assistant_chat_told, raft.assistant_rules,
// raft.assistant_send_as_owner and raft.turn_ended, as fixed per-kind fields (`AGENT_TRACE_FIELDS` there, whose keys are
// the list), never an attr that is not one of them.
// The rest are the kinds a plugin may write itself, through `PluginContext.trace` (`PLUGIN_TRACE_KINDS`). Activity and
// status skip them. `raft.state_save_failed` is no longer written (it is `raft.state_failed` now) and stays here only so
// a row of that kind still in an outbox is drained and read as a row, not dropped as damage.
export const TRACE_KINDS = ["model.call", "tool.call", "approval.wait", "container.lease", "inbound", "mount.seeded", "harness.open",
  "turn.stop", "js.run", "tool.refused", "model.attempt",
  "rebuild.decision", "rebuild.outcome", "rebuild.behaviour", "session.needs_reset", "turn.timing", "turn.end_unrecorded", "import.hold", "model.prewarm",
  "agent.ready", "mount.settings", "subagent.start", "subagent.turn", "subagent.model_changed", "github.refresh", "github.refresh_skipped", "raft.held", "raft.held_answer", "raft.state_failed", "raft.state_save_failed", "raft.mcp_call",
  "raft.assistant_wake", "raft.assistant_notify", "raft.assistant_rules", "raft.assistant_chat_told", "raft.assistant_send_as_owner", "raft.turn_ended", "raft.assistant_check", "raft.session_unsealable",
  "raft.agent_login_unresolved_refused", "appworld.sibling_unset", "raftbench.run_done", "raft.assistant_reminder", "raft.assistant_owner", "stamp.agent_login", "state.dropped",
  "raft.assistant_decision", "memory.shadow_due", "memory.shadow", "memory.observe", "memory.shadow_redact", "memory.shadow_clear",
  "raft.assistant_owner_actions", "sandbox.box_owner", "raft.assistant_forward_as_owner", "raft.assistant_owner_artifact", "raft.assistant_publish_artifact",
  "raft.assistant_publish_artifact_as_owner", "raft.assistant_card"] as const;
export type TraceKind = (typeof TRACE_KINDS)[number];

/**
 * The kinds a plugin may write (`PluginContext.trace`): its own facts, never a kind a seam of the kernel writes, so a
 * plugin cannot add a `tool.call` or a `model.call` the drain would count. The gateway refuses any other kind.
 * `raft.held` is a Raft call held for the model's decision, `raft.held_answer` the model's answer to one, and
 * `raft.state_failed` the Raft SDK's state that did not load or save (src/plugins/raft.ts says what each holds).
 * `raft.mcp_call` is one managed MCP call's end, on the call's span: the connector's server name and the remote tool's
 * name, and how it ended (`result`, `tool_error`, or the SDK's failure kind); never its arguments or its result
 * (src/plugins/raft-mcp.ts). `raft.assistant_wake` is one wake of a personal assistant's proactive check (a doorbell or
 * the morning brief) and what came of it — `skipped_empty`, `skipped_filtered`, `invoked`, `unreadable`, `paused`,
 * `night_deferred` or `failed` — with counts (`unreadable`: conversations no read of which succeeded), never content
 * (src/plugins/raft-assistant.ts). `raft.assistant_notify` is one notify call's end, on the call's span: its state
 * (`sent`, `nothing_to_send`, `kept_for_brief`, `not_sent`) and counts of the items given, sent and dropped by
 * category, never an item, a reference or a rule (src/plugins/raft-assistant.ts `notifyAttrs`). `raft.assistant_rules` is one
 * call of the assistant's preferences tool: its action, effect, subject kind and result (`added`, `exists`, `removed`,
 * `refused:<code>`…) and the rules' counts per effect and subject kind, never a name, an id or a note
 * (src/plugins/raft-assistant-rules.ts `rulesAttrs`). `raft.assistant_chat_told` counts the references an assistant's
 * chat reply to its owner recorded as told (`noteToldInChat`, only while Raft does not run the check), never which; with status `reply_fallback`, it is a chat turn's
 * closing text sent to the owner's DM because the turn sent nothing there (`replyFallback`): `reply_fallback` 1 when sent,
 * else 0, `result` (`sent`, `held`, `failed`) and a failure's `code`, and `failed_turn` 1 when the turn itself failed
 * and what was sent is the code's fixed line, never the text. `raft.assistant_send_as_owner` is one call of the
 * assistant's send-as-owner tool: its `result` (`sent`, `uncertain`, `failed`, `refused:<code>`), the target's form
 * (`target_kind`), `in_thread`, the message's length (`chars`), Raft's HTTP `status`, and how the target was resolved
 * (`resolved_by`, with `rows_read`, `pages_read` and `bound_hit` for an inbox read), never the message, a name or an
 * id (src/plugins/raft-assistant.ts `sendAsOwner`). `raft.turn_ended` is
 * Raft's answer to one turn's `turnEnded` report: `settled`, `skipped` (with Raft's reason) or `unreadable`, and how many
 * conversations the report named, never which (src/plugins/raft.ts `reportTurnEnd`). `raft.assistant_check` is a check
 * Raft runs (RFC 077 step 2): status `turn_ended` with the check's id, trigger, outcome and a failure's `error_code`
 * (`checkEnded`), or `import_sent` / `import_skipped` / `import_failed` for the switch-over import, with attempts and
 * Raft's status and code (`pushBriefImport`); never text. `raft.session_unsealable` is an Agent Login session kept for an
 * app that did not open, so the agent signs in again: why (`no_credential`, `does_not_decrypt` — sealed under another
 * credential, or damaged — `not_json`, `not_a_list`) and the Raft service id, never the row or the key
 * (src/plugins/raft-agent-login.ts `loadSession`). `raft.agent_login_unresolved_refused` is a raw Agent Login for a
 * service another plugin declares that `Plugin.refuse` let through, since it did not know that spelling (a Raft id or
 * client id no list in the isolate had named yet), and the handler refused once Raft resolved it: the tool, the
 * service and the action as the agent sent them, clipped, never a token (src/plugins/raft-agent-login.ts
 * `unresolvedRefusal`). It counts how often that window opens. `appworld.sibling_unset` is a second account's token an AppWorld
 * call could not get — left unset for an optional one whose mount is missing or has no account, the call going ahead,
 * and otherwise the call refused before any request: `not_callable` (`ctx.sibling` answered null for that mount;
 * when it does is PluginContext.sibling's), `no_credential`, or `withheld` (the other app does not list this one in
 * `siblingReaders`), with the parameter and the other mount's alias, never a token or a credential
 * (src/plugins/appworld.ts `invoke`). `raftbench.run_done` is one RaftBench run's end: its id
 * and revision, the outcome's fixed head (`accepted`, `refused`, `gave_up`, `stopped`), whose result was sent (`from`),
 * a plugin failure's fixed code (`failure`), the receipt's id, counts of fix-ups, model calls, reads and retries, and
 * how the result's shape was held to (`output`, `prompt_only`); never the result, a finding, the model's text or a
 * reason (src/plugins/raftbench.ts `traceDone`). It is not forwarded (cf/src/trace-forward.ts has no field for it).
 * `raft.assistant_reminder` is one call of the assistant's
 * Reminder tool: `action`, the action's name only when the app's manifest has it, and `outcome` (`actions`, `result`,
 * `approval_required`, `install_required`, `unavailable`, `refused:<why>` or `error:<SDK code>`), never the params, the
 * app's answer or its session (src/plugins/raft-assistant-reminder.ts). `raft.assistant_owner` is a credential context
 * read that changed the assistant's owner record: `kept` (a first record, or any field changed) with `via` (`listing`,
 * `recheck`), `first`, the stored `language` tag or null, `language_changed`, `timezone_set` and `raftCheck`; or
 * `dropped` (the context names no owner and a record was there). A read that changes nothing writes none. Never the
 * owner's id, handle or DM target (src/plugins/raft-assistant.ts `traceOwnerKept`). It is not forwarded.
 * `state.dropped` is a `remember` that found its document full and dropped its oldest lines to make room (`memory` and
 * `todo` refuse the line instead, and write none): the document's `key` and how many `lines` and `characters` went, never the lines or the document (src/plugins/state.ts `invoke`).
 * It is not forwarded: the receiver has no such kind (cf/src/trace-forward.ts `AGENT_TRACE_FIELDS`).
 * `raft.assistant_decision` is the end of a personal assistant's check session: whether it left a note of what it
 * decided (`noted`, status `noted` or `not_noted`), the note's `sent` (null without one), `sentActual` (the DMs the
 * wake's notify calls sent, as its code counted them; null when the object did not see the wake start), how many
 * `sources` it gave and how many of them the owner's reads showed (`ownerVisibleSources`), and the wake's `trigger`; never the note's reason
 * or a message id, which stay in the agent's own storage (src/plugins/raft-assistant.ts `decisionEnded`). Not forwarded.
 * `memory.shadow_due` is an agent's direct write to `memory` under `memoryWriter: "shadow"`, written by the state plugin
 * before it queues the memory subagent's shadow run for it (src/plugins/state.ts `queueShadow`): the write's `op`, the
 * `trigger` (`chat` or `check`) and the run's `job` id, never the write's text. Its heartbeat is a `memory.shadow` row
 * with the same `job`, written by the runtime when the run has ended (cf/src/runtime.ts `#memoryShadowEnded`): status
 * `changed`, `no_change` or `failed` with an `error` code, `ms` from its post to its end, and counts of the edits it
 * proposed (src/runtime/memory-shadow.ts `ShadowCounts`). A due row with no heartbeat is a run that never ran.
 * `memory.observe` is one finished turn of such an agent, classified: whether a memory `intent` appeared in it, whether
 * the agent `called` a memory write in it, `sampled` (always true in shadow) and `trigger`, or `failed` with an `error`
 * code. `memory.shadow_redact` is a write to `memory` whose removed text could not be redacted from the shadow runs
 * (src/plugins/state.ts): `error` (`redact_failed`, `unparsable_cell`), how many removed `lines`, and how many `rows`
 * held an unparsable cell; written only on a failure, since a success is `redactedRows` on the due row.
 * `memory.shadow_clear` is the operator's clear of an agent's shadow runs (src/store/memory-shadow.ts
 * `clearMemoryShadow`): how many rows were `deleted`, how many were still `queued` (each given a `cleared` heartbeat),
 * and `stillRecording`. None of the five is forwarded.
 * `raft.assistant_owner_actions` is a personal assistant's owner actions (src/plugins/raft-assistant-owner-actions.ts):
 * status `listed`, one per listing of an assistant's raft mount, with how many entries Raft's context listed
 * (`entries`), how many tools were made (`generated`, and by tier `direct`, `confirm`, `read`) and left out (`filtered`:
 * `unknown_tier`, `sdk_skipped`, `name_taken`, and `left_out` naming each as tool:tier:why) (`traceListing`); or
 * status `called`, one per call, with the tool, the `result` (`ok`, the SDK's failure code, or `refused:not_chat`),
 * Raft's HTTP `status`, its `error_code` and a confirm's `state` (`runOwnerAction`). Never an argument or Raft's text.
 * Not forwarded.
 * `raft.assistant_forward_as_owner` is one call of a personal assistant's forward tool (src/plugins/raft-assistant.ts
 * `forwardAsOwner`): status the `result` (`answered`, `refused` or `uncertain` for a forward that reached Raft,
 * `refused:<code>` for one refused before it), and for one that reached Raft its `request_id`, whether the reply read
 * a conversation other than the forwarded messages' own before it (`after_foreign_read`, with `reads_known`,
 * `source_known`, `foreign_read_count`, `inbox_reads`, `own_reads`, and the first conversation ids as `foreign_reads`
 * and `sources`), the counts of messages, destinations, joins and each result, the sent forwards' `sent_message_ids`,
 * and each destination's status, code, channel and message ids (`destination_results`). Ids, codes and counts only:
 * never a message, the note, a destination as named, a link or Raft's text. Not forwarded.
 * `raft.assistant_owner_artifact` is one call of a personal assistant's Artifact read (src/plugins/raft-assistant.ts
 * `ownerArtifact`): status the `result` (`answered`, `refused`, `uncertain` or `malformed` for a read that reached Raft,
 * `refused:<why>` for one refused before it), with whether a version, a path or a comments cursor was asked, Raft's
 * `http_status` and `code`, and for an answer the Artifact's id, its version and latest version, the file's kind and
 * size, whether it was cut, and counts of files, versions and comments. `raft.assistant_publish_artifact` is one call of
 * its publish (`publishArtifact`): status the `result` (`published`, `unchanged`, `refused`, `uncertain`, `malformed`,
 * `refused:<why>`), whether it was a new Artifact or a version, the counts of files, binary files and deletes, their
 * bytes, the base, whether seen was given, Raft's status and code, and the id and version Raft answered. Ids, sizes,
 * counts and codes only: never the Artifact as the model named it, a title, a path, a file's content, a comment or the
 * note. Neither is forwarded. `raft.assistant_publish_artifact_as_owner` is one call of the publish as the owner
 * (`publishArtifactAsOwner`): the publish's row, with the home's form (`home_kind`: `channel`, `dm`, `id`, `other`, or
 * null for a version, never the home as named) and, when published, the id of the home Raft answered (`home_id`). Not
 * forwarded. `raft.assistant_card` is one call of a personal assistant's request-card tools (src/plugins/raft-assistant.ts
 * `cardOperations`, `prepareCard`): `tool`, the result (`listed`, `off`, `prepared`, `refused`, `uncertain`, or why it
 * was refused before sending), the count of operations listed or steps prepared, Raft's status and code, and the card's
 * message id. Never an operation's args, the note or the summary. Not forwarded.
 * `sandbox.box_owner` is a box a sandbox mount's record named, read for whose it is before anything was sent to it
 * (src/plugins/sandbox.ts `ownedProvider`): status `box_not_ours` (verdict `blocked`) when it was made for another
 * agent and the record let go of it, or `owner_unknown` (verdict `blocked`) when the provider lists it with no owner,
 * so it cannot be shown to be this agent's, and the record let go of it the same way; with
 * `code` (the status again), `tenant`, `agent`, `mount`, `machine` and `box`, the box's id. Not forwarded.
 */
export const PLUGIN_TRACE_KINDS = ["raft.held", "raft.held_answer", "raft.state_failed", "raft.mcp_call", "raft.assistant_wake", "raft.assistant_notify",
  "raft.assistant_rules", "raft.assistant_chat_told", "raft.assistant_send_as_owner", "raft.turn_ended", "raft.assistant_check",
  "raft.session_unsealable", "raft.agent_login_unresolved_refused", "appworld.sibling_unset", "raftbench.run_done", "raft.assistant_reminder", "raft.assistant_owner",
  "stamp.agent_login", "state.dropped", "raft.assistant_decision", "memory.shadow_due", "memory.shadow_redact",
  "raft.assistant_owner_actions", "sandbox.box_owner", "raft.assistant_forward_as_owner", "raft.assistant_owner_artifact", "raft.assistant_publish_artifact",
  "raft.assistant_publish_artifact_as_owner", "raft.assistant_card",
] as const satisfies readonly TraceKind[];
export type PluginTraceKind = (typeof PLUGIN_TRACE_KINDS)[number];

export const TRACE_VERDICTS = ["ok", "failed", "blocked", "cancelled"] as const;
export type TraceVerdict = (typeof TRACE_VERDICTS)[number];

/** The longest a single field may be; anything longer is cut, like USAGE_KEY_MAX. */
export const TRACE_FIELD_MAX = 200;
/** The longest serialized `attrs` may be; whole keys are dropped to fit. */
export const TRACE_ATTRS_MAX = 4_000;

export interface TraceRow {
  /** ms since the epoch: when the span closed. */
  at: number;
  tenantId: string;
  agentId: string;
  kind: TraceKind;
  /** The durable id the row joins back to: mj_…, op_…, a hookId, a boxId. */
  spanId: string;
  /** The enclosing span's id, on the rare write site that genuinely knows it. */
  parentId?: string;
  /** What the seam said, verbatim. */
  status: string;
  /** The normalized reading of `status`, decided at append. */
  verdict: TraceVerdict;
  /** What the span measured, when the seam knows it. */
  ms?: number;
  /** Small JSON-able facts; whole keys drop to fit TRACE_ATTRS_MAX. */
  attrs: Record<string, unknown>;
}

export interface TraceOutboxRow extends Omit<TraceRow, "attrs"> {
  seq: number;
  attrs: Record<string, unknown>;
}

export function ensureTraceOutbox(sql: Sql) {
  sql.exec(TABLE);
}

const cut = (s: string) => s.slice(0, TRACE_FIELD_MAX);

/**
 * What one row becomes on the wire. Keys drop whole, last-written first, so
 * what survives is predictable and a seam writes the facts it cares about
 * first; a dropped key is announced rather than discovered.
 */
function attrsOf(attrs: Record<string, unknown>): string {
  const body: Record<string, unknown> = { ...attrs };
  let text = JSON.stringify(body);
  const keys = Object.keys(body);
  while (text.length > TRACE_ATTRS_MAX && keys.length) {
    delete body[keys.pop()!];
    body.truncated = true;
    text = JSON.stringify(body);
  }
  return text;
}

export function appendTrace(sql: Sql, rows: readonly TraceRow[]) {
  ensureTraceOutbox(sql);
  for (const row of rows) {
    // A row without its join key or its time is an orphan by definition; so
    // is a row whose vocabulary is not the contract's — the drain dispatches
    // on kind and verdict, and a wrong value would not redden there, it
    // would just take the wrong branch. The seam has a bug and the test at
    // that seam is the place it shows.
    if (!Number.isFinite(row.at) || !row.kind || !row.spanId) continue;
    if (!isKind(row.kind) || !isVerdict(row.verdict)) continue;
    // The same row, as a log line as it is written: the per-agent timeline, readable before the export
    // batches it to R2. Written inside the caller's transaction, so a rolled-back one leaves a line whose
    // row never landed; `spanId` is what checks a line against the export.
    logEvent("trace", {
      tenantId: row.tenantId, agentId: row.agentId, spanId: row.spanId, kind: row.kind, status: row.status, verdict: row.verdict,
      ms: row.ms === undefined ? null : Math.round(row.ms), at: new Date(Math.floor(row.at)).toISOString(),
      mount: typeof row.attrs?.mount === "string" ? row.attrs.mount : undefined,
      tool: typeof row.attrs?.tool === "string" ? row.attrs.tool : undefined,
    });
    sql.exec(
      "INSERT INTO trace_outbox(at, tenant_id, agent_id, kind, span_id, parent_id, status, verdict, ms, attrs) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?)",
      Math.floor(row.at), row.tenantId, row.agentId, cut(row.kind), cut(row.spanId),
      row.parentId === undefined ? null : cut(row.parentId), cut(row.status), cut(row.verdict),
      row.ms === undefined ? null : Math.round(row.ms), attrsOf(row.attrs ?? {}),
    );
  }
}

export interface PendingTrace {
  rows: TraceOutboxRow[];
  /** Rows read but left out because kind or verdict was not the contract's vocabulary. */
  dropped: number;
  /**
   * Those rows by what was wrong, with how many of each: `kind:<stored kind>` for a kind not in TRACE_KINDS, or
   * `verdict:<kind>:<stored verdict>` for a known kind whose verdict is not in TRACE_VERDICTS (a row wrong in both is a
   * `kind:` one). What was wrong comes first so that the cut keeps it: each key is cut to DROPPED_KIND_MAX characters,
   * since the values came from storage and could be anything, and past DROPPED_KINDS_MAX distinct keys the rest are
   * counted under `…`. Empty when nothing was dropped. A dropped row's attrs are never read, so they cannot reach a log
   * through this.
   */
  droppedKinds: Record<string, number>;
  /** The first dropped row's seq, to find it in the outbox before the export prunes it; null when none was dropped. */
  firstDroppedSeq: number | null;
  /**
   * The last seq this read examined (`afterSeq` when it examined none), so a
   * drain can move its cursor past rows that were dropped: a batch made only
   * of damaged rows would otherwise be read, dropped and warned about on every
   * pass for ever.
   */
  through: number;
}

/** How much of a dropped row's key is said (`PendingTrace.droppedKinds`). */
export const DROPPED_KIND_MAX = 60;
/** How many distinct dropped keys are said by name in one read; the rest are counted under `…`. */
export const DROPPED_KINDS_MAX = 10;

const isMember = <T extends string>(table: readonly T[], s: string): s is T =>
  (table as readonly string[]).includes(s);
const isKind = (s: string): s is TraceKind => isMember(TRACE_KINDS, s);
const isVerdict = (s: string): s is TraceVerdict => isMember(TRACE_VERDICTS, s);

/** Rows after `afterSeq`, oldest first, at most `limit`. */
export function pendingTrace(sql: Sql, afterSeq: number, limit = 1000): PendingTrace {
  ensureTraceOutbox(sql);
  let dropped = 0;
  // A Map, not an object: a stored kind such as `__proto__` or `constructor` is a key like any other.
  const droppedKinds = new Map<string, number>();
  let firstDroppedSeq: number | null = null;
  let through = afterSeq;
  const rows = sql.exec(
    "SELECT seq, at, tenant_id, agent_id, kind, span_id, parent_id, status, verdict, ms, attrs " +
    "FROM trace_outbox WHERE seq > ? ORDER BY seq LIMIT ?",
    afterSeq, limit,
  ).toArray().flatMap((r: any) => {
    // No `as` on the way back: the type is the contract, and the contract is
    // checked against the stored string, or a wrong value rides into the
    // drain's dispatch as a "valid" one.
    through = Math.max(through, Number(r.seq));
    const kind = String(r.kind);
    const verdict = String(r.verdict);
    if (!isKind(kind) || !isVerdict(verdict)) {
      dropped++;
      firstDroppedSeq ??= Number(r.seq);
      const named = (isKind(kind) ? `verdict:${kind}:${verdict}` : `kind:${kind}`).slice(0, DROPPED_KIND_MAX);
      const key = droppedKinds.has(named) || droppedKinds.size < DROPPED_KINDS_MAX ? named : "…";
      droppedKinds.set(key, (droppedKinds.get(key) ?? 0) + 1);
      return [];
    }
    const parsed = (() => { try { return JSON.parse(String(r.attrs)); } catch { return undefined; } })();
    return [{
      seq: Number(r.seq),
      at: Number(r.at),
      tenantId: String(r.tenant_id),
      agentId: String(r.agent_id),
      kind,
      spanId: String(r.span_id),
      parentId: r.parent_id === null ? undefined : String(r.parent_id),
      status: String(r.status),
      verdict,
      ms: r.ms === null ? undefined : Number(r.ms),
      // Written only by appendTrace, so a wrong shape means storage damage.
      // One shape catches the class — unparsable or not-an-object — so a
      // damaged row is visible without inventing a second taxonomy for it.
      attrs: (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : { unparseable: true },
    }];
  });
  return { rows, dropped, droppedKinds: Object.fromEntries(droppedKinds), firstDroppedSeq, through };
}

/** Forget rows the drain already took. */
export function pruneTrace(sql: Sql, throughSeq: number) {
  ensureTraceOutbox(sql);
  sql.exec("DELETE FROM trace_outbox WHERE seq <= ?", throughSeq);
}
