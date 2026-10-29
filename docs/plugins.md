# Writing a plugin

A plugin is the only way an agent reaches anything outside its own object. It
declares tools; an operator mounts it for an agent under an alias, with
settings, a credential reference and a policy; every call then goes through the
tool gateway (`src/runtime/gateway.ts`), which applies the policy, resolves the
credential server-side, pins the plugin version and records the operation.
The plugin never decides whether it may run, and the model never sees a
credential.

This page is the how-to. The contract itself is `src/plugins/types.ts`, and
each member's explanation lives in the JSDoc above it. This page does not
repeat those explanations, because a copy of an interface drifts from it. To
read the whole contract as one page, generate it from the source:

    node scripts/plugin-map.ts > plugin-contract.html

## Contributing a plugin

Plugins are part of this repository and are built into the deployment. There
is no way yet to install a plugin into a running deployment, so a plugin for a
service is contributed as a pull request that adds:

- the plugin, as a file under `src/plugins/`;
- its tests, under `test/`;
- one line registering it in `cf/src/runtime.ts` (see below).

Pull requests adding plugins are open to anyone (see `AGENTS.md`). A plugin
for a well-known service (an issue tracker, a calendar, a store) is the
expected kind of contribution. Other changes under `cf/` need an issue first;
the one line that registers a new plugin is exempt.

## The smallest plugin

```ts
import type { Json } from "../core/types.ts";
import type { Plugin } from "./types.ts";

export const notesPlugin: Plugin = {
  id: "notes",
  version: "1.0.0",
  // The one store this plugin keeps, under one key. Declared here so the
  // kernel opens it for each mount; the plugin never names a database.
  database: { version: 1, stores: { note: {} } },
  tools: [
    {
      name: "read_note",
      summary: "Read the note saved on this mount, or null if there is none.",
      parameters: { type: "object", properties: {} },
      sideEffects: "read",
      idempotency: "native",
    },
    {
      name: "write_note",
      summary: "Replace the note saved on this mount.",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      sideEffects: "write",
      idempotency: "native",
    },
  ],
  config: [
    { name: "maxChars", type: "number", default: 2000,
      summary: "Longest note this mount will keep." },
  ],

  async invoke(tool, args, ctx): Promise<Json> {
    const max = (ctx.publicConfig.maxChars as number | undefined) ?? 2000;
    if (tool === "read_note") return { note: (await ctx.db.get("note", "text")) ?? null };
    if (tool === "write_note") {
      const text = String((args as { text?: unknown })?.text ?? "");
      if (text.length > max) {
        throw new Error(`note has ${text.length} characters; the limit is ${max}`);
      }
      await ctx.db.put("note", text, "text");
      return { saved: text.length };
    }
    throw new Error(`unknown tool: ${tool}`);
  },
};
```

`src/plugins/demo.ts` is the same size and is what production runs.
Once a plugin talks to a real service, copy from `http.ts` (network access,
settings, no credential) and `github.ts` (an optional token, a credential
check, retryable errors).

To ship it, add it to the list in `AgentRuntime`'s constructor
(`cf/src/runtime.ts`) **after the last plugin already there** and before
`builtinToolsPlugin`. The order is not cosmetic: prompt contributions are
appended in registry order, and the provider caches the prompt prefix, so a
plugin inserted in the middle changes every byte after it for every agent.

Then mount it for an agent from the console's Plugins page.

## Conventions

Each of these exists because breaking it has already cost something. The
reason is in the JSDoc of the member it concerns.

**Tool names are permanent.** The model sees `<alias>__<tool>`
(`qualifyMountedTools` in `src/runtime/pi-tools.ts`), and a session remembers
the names it was opened with. Renaming a tool, or changing how names are
formed, makes every session opened before the change fail at admission. A
rename is a migration, not a relabel.

**A retired tool name is declared.** When a tool is renamed or removed anyway,
list the old name in `retired`: old name to the tool that replaced it, or
`null` when nothing did (`raft` declares the hand-written tools its generated
ones replaced, `RETIRED` in `src/plugins/raft.ts`). A model goes on calling a
name it has seen, and pi answers an unknown name with a line that reads as a
passing fault, so an agent retries it. The runtime puts what `retired` says in
that line's place before the next request — renamed, and what to call instead;
or removed (`src/runtime/unavailable-tool.ts`). Names are the plugin's own, not
`<alias>__<tool>`. Every target must be one of the plugin's `tools` and no old
name may be one; test both, as `test/unavailable-tool.ts` does for raft.

**Do not write the alias into text.** The operator picks the alias. When an
error or a prompt paragraph has to name one of the plugin's tools, build the
name from `ctx.alias`, not from the plugin id.

**Declare side effects truthfully.** `sideEffects` decides which half of the
mount's policy (`read` or `write`) applies to a tool that has no policy of its
own. A tool whose misuse cannot be undone is named in `defaultPolicy` on the
plugin (`{ tools: { merge: "approval" } }`): a person signs it on a mount whose
policy does not name it, where an absent policy would otherwise allow it. A write declared as a read escapes an operator's "writes need approval".
It also decides replay: a read may be repeated after an interruption, and a
write is repeated only when its `idempotency` is `native` (`replayPolicy` in
`src/runtime/pi-tools.ts`). Declare `native` only when calling the tool twice
really leaves the same result as calling it once.

**A tool that both reads and writes classifies each call.** One tool that runs
many commands (a generic tool forwarding a command line, say) cannot pick one
`sideEffects`: declared "write", every read it makes is held where writes are.
Declare it "write" and implement `classify(tool, args)` on the plugin: a call
it answers exactly "read" is a read for the mount's policy (`callSideEffects`
in `src/plugins/types.ts`). The declaration is the ceiling — `classify` can
only lower a declared write, and is not asked for a declared read — because
replay and the duplicate-attempt guard keep reading the declaration: a
declared read raised to a write would be rerun after a crash under a new
operation id and land twice. It fails closed: `undefined`, a throw, or any
other value leaves the call a write.

**A call the plugin will never run is refused, not held.** A tool that refuses
some of its calls whatever the mount allows (stamp's `api` on a merge, say)
answers them from `refuse(tool, args)` on the plugin with the sentence the
agent should read. The gateway asks it before the policy (`refusalOf` in
`src/plugins/types.ts`), so the call ends `rejected` with code `route_refused`,
as a route a bridge's table refuses does, and no approval card is made: a card
a person approves only to see the call fail spends a human click on nothing. It
is asked on an approved replay as well, so a card held before the plugin
learned to refuse that call does not run it. It only refuses — `undefined`
leaves the call to the policy as before — and fails closed: a throw, or an
answer that is not a non-empty string, refuses the call with a fixed message,
and so does a reason past 300 characters (`String.length`): never a cut copy
of it. The bound is on this hook's answer only, not on a route table's texts.
The operation ends `rejected`, and its `tool.call` trace row carries the
refusal's code and sentence (bounded and redacted, as a failure's are), never
the arguments, so a refused attempt leaves a record of what refused it.
Keep the same refusal in the tool's handler too, for an `invoke` that does not
come through the gateway. `test/plugin-refuse.ts` holds the core's half.

**Errors are for the model.** Throw an `Error` whose message says what went
wrong and what to do instead; the gateway returns it as a `tool_error`. When a
request may have reached the service before failing (a timeout, a 5xx), set
`retryable = true` on the error, so the operation is recorded as `unknown`
rather than `failed`. `github.ts` shows the pattern.

**Declare every setting.** A mount whose settings contain a key the plugin does
not declare is refused when the mount is written (`validateMount` in
`src/runtime/mount-config.ts`). This catches a typo such as `timeout_ms` for
`timeoutMs` while a person is there to read the message. A plugin that declares
no settings takes none: only `account`, which belongs to no plugin — the
catalogue writes it, and the model reads it as that mount's `label` in
`tools.mounts` — is accepted on it.
That last part used to be the opposite — a plugin with `config: []` accepted
every key — and the reason it changed is the next sentence. Settings are flat:
`string`, `number`, `boolean` or `string[]`. Settings are public (they appear
in the console and in `tools.mounts`), so a credential never goes in one; on a
plugin that declared nothing there was no declaration for that rule to be
checked against, which left it unguarded exactly where nobody was looking. A
setting whose name sounds like a credential must carry
`references: "credential"`; the check for that runs over the `everyPlugin`
list in `test/mount-config.ts`, so it only covers a plugin that list names.

**Say which settings an operator may change in place.** A setting marked
`changeable: true` can be changed on a mount that already exists, through
`PATCH /admin/mounts {tenantId, agentId, alias, settings}` (operator token):
the keys given are merged into the mount's settings, each must be declared,
marked and of its declared type, and the merged whole is judged by
`validateMount` like any other write. **A key given `null` is a deletion**, not
a value — no setting type can hold null, so the reading is unambiguous
(`MountSettingsPatch`, and `test/mount-settings.ts` asks the premise directly so
a nullable type would redden there). A declared, `changeable` setting so deleted
goes back to the plugin's default. A key the plugin does **not** declare can
only be deleted that way: it is a typo or a row from an older build, and until
this existed a single one froze every setting on its mount, because the merged
whole was validated and the stray key failed it whatever else the patch named. `account`, the catalogue's label for the
mount, is neither: a PATCH can not set it and can not delete it. Only the settings are written, so the
mount's credential, installation id, tool snapshot and plugin database are
kept, and the next call runs with the new values, since every call's context
is built from the mount row read for that call. The answer is
`{alias, plugin, config, changed}`: the mount's settings after the change and
the keys whose value moved. A setting not marked is refused with 400, and
should not be marked when it says what the mount is connected to (raft's
`serverUrl`): moving that in place would carry the credential and the state to
another server. A marked setting is also kept when the mount is asked for
again without it: an add that names only the other settings, with the same
values, is a repeat (`repeatsMount` in `src/runtime/mount-config.ts`), which is
what keeps it across provisioning's re-adopt of the `raft` mount. Each change
is logged by the Worker as `mount.settings` (tenant, agent, alias, plugin, the
changed keys) and written as a `mount.settings` trace row.

**Declare the credential; never pass it on.** If the plugin uses a credential,
declare it in `credential` (`CredentialSpec`). The console builds its form from
that declaration, and a mount that needs an account but has none is refused
when it is written. Implement `checkCredential` if the service can say whose
key it is, and keep its two failures distinct: `rejected` (the service said no)
and `unreachable` (no answer). The credential arrives as `ctx.credential`. It
must not appear in a result, an error message, a background handle, a prompt
contribution or a log line. If the credential can be sent to a host the agent
chooses, the plugin must bound that host with a setting. `http` declares no
credential today, but its `allowedHosts` setting is already marked
`requiredWithCredential` for the day it does.

**A credential the far end stops taking.** Where the deployment can renew a
mount's credential (today an expiring GitHub user token from Connect GitHub,
cf/src/github-refresh.ts), the context carries `ctx.credentialRejected`. A
plugin that gets the service's "this credential is no longer valid" (GitHub's
`401`) calls it once with the credential it sent, and on `{ credential }`
makes the call once more with that one. A refusal of the retry is reported
like any other: an endpoint may refuse a kind of credential whatever its state,
so a `401` is never taken as the authorization being gone. `{ reconnect }` is
the sentence to put in the error when the renewal itself was refused, which
only the person can mend. `null` means there is nothing to renew with, nobody
answered, or the credential was renewed moments ago, and the failure is
reported as it would be without the hook. Renewing before a token expires
needs nothing from the plugin: it happens where the credential is read.

**Say which identity a call was made with.** `ctx.credential` being null has
several causes, and different people fix them: the mount names no credential,
so its owner attaches an account; it names `agent:<name>` and that row is gone,
so whoever holds that credential writes it again; it names `operator:` or
`env:` and this deployment does not hold it, so whoever deploys configures it.
They arrive as the same null, so a plugin that writes "this mount has no
account" into a failure states a guess as a fact, and the advice that follows
the guess sends the wrong person. Read `credentialState(ctx)`, which is
`credential` together with `credentialRefKind`, and put `identityNote(ctx)` in
the message: one wording per state, each ending in the action it implies, and
`unreported` (a caller that did not say) names the possibilities rather than
picking one. The kind is *whose* credential, never which one and never its
value — a reference has structure, and `src/store/refs.ts` exists because raw
references named the bucket, the tenant and the agent in every result that
carried one.

Put it on the error as a field as well, with `markIdentity(error, ctx)`
(`ToolErrorFields`). The sentence is for a person; the console renders stored
events and badges them, and a badge matched out of prose breaks silently the
next time the prose changes. Data beside the message, wording in it.

Say it when a credential *did* arrive, too. A failure that does not record the
identity behind it can only be attributed later by reading the source of the
build that produced the message — which in the reading that prompted this meant
three builds, because the sentence a conclusion rested on did not exist yet on
the day of the call.

**Keep per-mount state in `ctx.db`.** Declare it under `database` — a
`version`, the `stores` (each with an optional `keyPath`, one index, and the
`listed` keys a diagnosis may name), and an `upgrade(db, oldVersion)` for when
the shape changes — and use it the way you would idb's wrapper: `get`, `put`,
`delete`, `getAll`, `getAllFromIndex`, `count`, and `transaction` for a
read-decide-write. It belongs to one mount, survives across calls and runs,
and is never shown to the model. Two mounts of the same plugin never share it,
and two plugins never share a mount's rows, even under the same alias. Reads
come back `unknown`: verify the shape and fail to empty, because the data
outlives the code that wrote it. The full rules are on `DbSpec` in
`src/plugins/types.ts`.

**What must outlive one mount goes in `ctx.agentDb`.** The same declaration,
opened for the agent instead of the mount: every mount of your plugin on that
agent shares it, and removing or renaming a mount never touches it (`ctx.db` is
deleted with its mount and moves with a rename). It is still one agent's, one
tenant's and one plugin's — the rows are filed under a reserved alias that no
mount can take (`AGENT_SCOPE_ALIAS`, `src/store/plugin-db.ts`), and the
operator's storage page shows them as agent-level. The gateway hands it to a
mount's calls and to a credential check; it is absent elsewhere (a prompt
contribution, usage, a diagnosis), and a plugin that needs it must treat
absence as a refusal, not as "nothing kept". Like a mount's rows, these stay
when the agent is deleted: a deleted agent's object is kept as a record. Stamp
uses it to remember every session a person has given the agent, so one pasted
into a new mount after the old one was removed is refused instead of presented
again (`test/stamp-plugin.ts`, `test/plugin-db.ts`).

**The version is a pin.** Mounts record the registry's `version`, and the
gateway refuses a call when a mount's pin and the registry disagree. Only raise
the version, never lower it. Removing a plugin id makes every existing mount of
it refuse every call (`test/mount-pin.ts`).

**Declare `holds` if the plugin reserves something billed** — a container, a
session, a seat, a lease. It is one group, because the four parts are one
decision:

```ts
holds: {
  tools: { release: "release", postpone: "quiet" },
  activity(ctx),        // what is alive right now
  usage?(ctx),          // what it has cost, as far as this mount can say
  release(ctx),         // let go of it
}
```

`activity` must not need the credential and must not call anything remote: it
is asked on a timer, and often when the credential has been removed. Read
`ctx.db` and answer. `release` must be safe to call twice, it releases
everything the mount holds *for the agent* rather than what one conversation
used, and it throws when it could not let go of something still being billed.

`tools` names the plugin's own tools for the two things the framework has to be
able to tell an agent to do. `release` is required; `postpone` is for a
resource with a lease. **Give the key, not a sentence.** The framework resolves
each name against what the model was actually offered, because qualification
sanitises the alias and breaks ties at the length cap — a name rebuilt as
`<alias>__release` resolves, and on a collision it is another mount's tool.

**The framework does the reminding, and the plugin does not.** From `holds`
alone it writes three sentences: what the agent is already holding when a
session opens, a line after each of that mount's results, and a warning shortly
before an idle resource is taken. So do not put any of that in a tool result.
What *is* the plugin's — how to release it, what survives a release, the lease's
own terms — belongs in its tool descriptions, where the model reads it every
turn instead of on one result (`src/runtime/held.ts`, `test/held.ts`).

**Serialisation follows from `holds`; there is no separate flag.** A plugin
that holds something has its calls serialised for the whole turn, not only its
own mount's. This used to be a member named `exclusive` that a plugin set
itself, and it could disagree with `holds` — one of the two was then wrong with
nothing saying which. `isExclusive` derives it, so the two cannot part.

**Whether new agents get the plugin is not the plugin's to say.** There is no
field for it. The deployment catalogue, `AgentRuntime.DEFAULT_MOUNTS` in
`cf/src/runtime.ts`, is the only source: a plugin listed there is seeded for
every agent, and one that is not has to be switched on and mounted. To change
the default, change the catalogue — an agent's own answer still overrides it
either way (`pluginEnabled`).

Each catalogue row says which agents it is for and when it was added: `for`
lists agent kinds (`"console"`, `"raft"`, `"api"`) and `since` the catalogue
revision. An agent's kind is read from its record (`agentKind`): `"raft"`
when Raft made it (`provisionedBy`), `"api"` when the Agents API did (the
`openai` config its adopt writes), else `"console"`. The seven original rows
are `for: ["console", "raft"]`, `since: 1`; `reminder` is `for: ["console"]`,
`since: 2`, because Raft wakes its agents through its own channel and the
plugin's `create` refuses there. `stamp` is `for: ["raft"]`, `since: 3`,
because it signs in through Raft Agent Login (`stamp_login`), which only an
agent Raft hosts can do. No row is for `"api"`: an API agent opened
in the console is provisioned like any other, and gets nothing from the
catalogue. Its container comes from the Agents API's own pick of the rows
(`apiAgentSeeds`), passed as an explicit list, where `for` is not asked.
The record is the fact
because it exists before any mount does: Raft provisioning writes it, then
seeds, then adds the `raft` mount (`cf/src/provision/steps.ts`), and the
Agents API adopts before it seeds.

**A row can also depend on the one agent.** `unavailable()` answers for the
whole deployment; `unavailableFor(agent)` answers for one agent, and is what
keeps `stamp` off a Raft agent whose server does not have the Stamp app
installed, since a mount's tools are in every request's schema and most agents
never ship code. The reconcile asks it only for a row that is for the agent's
kind and whose outcome on the agent is not final (`added` or `present`), so
nothing is asked once the mount is there. Its reason is part of the pass's
key, so a changed verdict runs the pass again, and an unchanged one writes
nothing; keep each reason a fixed string. It must not make a turn wait:
`serverHasIntegration` answers from the runtime's per-agent memory of Raft's
read-only app list (`ToolGateway.integrationInstalled`, never the login or
grant route) and, when that is missing or stale, starts a read in the
background, so the mount arrives on a later turn: the first turn that
starts after the read has answered "yes". A turn already running keeps the
tools it started with (`reuseHarness`), so an agent checking right after a
deploy sees no `stamp` at first and sees it from its next message on. An
agent inside a long turn cannot make it appear by checking again: the new
tools arrive with the turn that the next message starts. A "no" is kept for an hour,
a failed read for a minute with the verdict before it; "unknown" (no usable
`raft` mount, or no Raft credential) asks nothing of Raft and is not kept.
`stamp` withholds on "no" and "unknown" alike.

**A seeded `stamp` mount needs an operator to remove it.** `removeMount`
from the console refuses a mount whose plugin has no `consoleMount` or that
the console did not add, and the seeded mount is neither. That is on purpose
for now: `sdk:stamp` (in `run_js`) and the `stamp.write` policy key name the
alias, so a mount removed or renamed by its owner would leave both pointing at
nothing. An operator removes it through `/admin/mounts`; the catalogue never
adds it again (`added` is final).

A catalogue row's alias is reserved on every agent, whether or not the row
applies to it: `addMount` refuses another plugin under it, so no mount from
the console or `/admin/mounts` can be called `reminder` unless it is a
`reminder` mount, even on a Raft agent or a deployment without reminder-app.

Each agent is reconciled with the catalogue where a turn starts — every
message goes through `postMessage`: a prompt, a console steer or follow-up, a
hook or Raft push, a background job's completion, a lease warning — and where
`provision` makes an agent or the console opens one (`reconcileSeeds` in
`cf/src/runtime.ts`). Not when an agent is only read: status, transcripts and
`/admin/diagnose` change nothing. A pass judges each row: `not-for` when its
`for` excludes the agent's kind, `unavailable` when its plugin says so
(below), `declined` when the agent has switched the plugin off, `refused`
when its settings do not validate or another plugin holds its alias,
`present` when the agent already has it — under its alias, or under any
alias, since two identical tool sets confuse the model and an operator's
rename (`web` to `x`) would otherwise bring a second `web` back — and
otherwise `added`. `present` is asked first, before `not-for`, `unavailable`
and `declined`, so a mount the agent had while its plugin was switched off is
not brought back after an operator removes it. The outcomes are kept per agent, one row per entry (alias
and `since`), beside the key the pass was judged from: the catalogue and its
revision (the highest `since`), the agent's kind, its plugin choices, and
which plugins are unavailable (`src/store/seed-record.ts`). A pass whose key
is unchanged reads and does nothing; when it moves, only the entries the agent
never had are judged again — `declined`, `unavailable`, `refused`, or a new
row — so the owner switching a plugin on or the deployment gaining the
configuration adds it. An entry once `added` or `present` is never added
again, even after its alias is freed: an operator's removal stays removed.
Each changed outcome is a `mount.seeded` trace row, written in
the transaction that adds the mount.

An agent that gains an entry after it was made is told, once. The pass that
adds the mount records a pending notice in the same transaction, and the next
prompt or steer (`postMessage`; not a follow-up, which on an idle agent is
queued and reaches the model only behind some later run) carries one line
per pending capability at its head, in the harness's own voice (`[a notice
from the harness, not a message from the user] …`); the notice is stamped
delivered as that message is written, so two racing messages say it once. No
turn is started to say it, and it is not put in the system prompt. A row may
carry `notice`, a function of the offered tool names (`tool("create")` answers
what the model was offered, never a guessed `alias__tool`), saying what the
capability is and how to use it — never the deployment behind it; without one
the line is the plugin's own tool descriptions. A notice waits while the
harness taking the message does not offer the entry's tools (a steer into a
turn that began before the mount). One that can never be true is voided,
with its reason, and never judged again: its mount is gone, its alias now
holds another plugin's mount (the line would name that plugin's tools in the
harness's voice), or the plugin is switched off or no longer installed. What a new agent's first pass mounts is
not announced: that pass (no record yet, no mounts) gives the agent its first
tools, so there is nothing for them to be news against; an agent made before
the record existed has its mounts, and is told what its first pass adds. The
`mount.seeded` row of an `added` entry says which (`notice`: `pending` or
`first tools`), and the record keeps when each notice was delivered
(`seed_notices`). An Agents API agent is never reconciled,
nor one provisioned with an explicit list (`chosen: true`: a bench arm, the
Agents API's container), which `provision` marks so, nor any agent under the
bench tenant (`BENCH_TENANT`), which also covers bench agents made before the
mark existed; a caller's list may name a plugin twice. No path provisions a
demo agent today: an agent carrying the `ops` mount the seed list gave every
agent before #213 is a console agent and is reconciled as one, and the
console's default tenant `demo` names no demo. A mount already there is left alone, and the console's
settings reconcile (`uiEnsure`) touches only the rows that apply to the agent.

**Declare `provides` for what the plugin can give a session.** Today the one
value is `"container"`. The agents API picks a plugin to seed by asking what
each one offers rather than by looking for the id `sandbox`, so a second
plugin that can run a container is chosen without the kernel learning its
name.

**Declare `sideEffects` honestly, and `actsAs: "self"` only for scratch.** A
subagent (docs/agent-surface.md, "Subagents") is read-only: it is offered a tool
only when the tool declares `sideEffects: "read"`, or the plugin declares
`actsAs: "self"`, and its call to anything else, a program's included, is refused
at dispatch. A tool with no `sideEffects` counts as a write. `actsAs: "self"` says
every write of the plugin acts on nothing but the caller's own scratch: no
message, no change anyone else sees, no credential used, nothing the agent's
memory or workspace keeps. No built-in plugin declares it; leave it out unless
that is true of every write, and the plugin is withheld from subagents by default.

**Declare `sandboxForm` when the service has a command-line tool.** It says
what a mount of the plugin becomes inside the agent's container: the environment
variables the tool reads, the headers it sends the credential in, and the hosts
those headers may go to. The container wires in every mount that declares one
and holds a credential — found through `ctx.sandboxForms()`, never by a plugin's
name — so a new service's CLI works in the container with no change there. The
container only ever holds a placeholder; run9's egress proxy swaps the
credential in on requests to the declared hosts, so the agent cannot read it
there either. Two mounts that claim the same name (two GitHub accounts, one
`GH_TOKEN`) are both left out, and the result says why. `github` is the first
declarer: `gh` and `git`.

**Reading a plugin's name is not always wrong; here is the test.** Naming a
plugin is exactly what the deployment catalogue and a test fixture do, and they
are right to: they are saying *which one to mount*. It becomes a defect when the
code is *picking* one out of a set a third party can join. The question that
separates them: **if someone adds a second plugin that does this same thing
tomorrow, does this line pick the wrong one?**

The console's container panel filtered mounts by `m.plugin === "sandbox"`, over
the agent's whole mount list — which anyone's plugin can enter — so the second
container-providing plugin would have silently vanished from the panel. It asks
`provides` now (#501). `AgentRuntime.DEFAULT_MOUNTS` names `sandbox` and is
right to, because a catalogue's whole job is to say which one. A bench harness
that mounts a plugin and then meters that same alias is naming its own fixture:
nothing can enter a set of one it built itself a few lines earlier in the same
harness (`benchSweStart` mounts it, `benchSweStats` meters it).

Note what the test is *not*: "is this in the kernel". `cf/src/` is production
code too, and the bench line is fine there for a reason that has nothing to do
with where it lives.

**Declare `reads: "parked-result"` on a tool that can read a parked result
back.** A result too large for the conversation is stored and replaced with a
reference, and the runtime finds the tool that opens one by this declaration —
not by the plugin id plus a tool name. Without it, a large result is truncated
instead of parked, and nothing says why.

**`reads: "own-state"` is the state plugin's `get`, and nobody else's.** It
says the tool returns a value the agent itself stored, so the runtime holds
its result to the read-back line instead of parking it at 4 KiB: parked, the
agent only reads the same bytes back with one more call (`limitForCall`,
`cf/src/runtime.ts`). The runtime trusts the declaration and never looks at
what the tool returns or what it is called, so `test/console-mounts.ts` pins
the exact list of tools that declare it; `secret_get` stays parked by not
declaring it. Adding a second declarer means changing that list, with a
reason.

**Show the model an image with a `view` field, never with its bytes.** A result
object may carry one reserved top-level field, `view: { ref, mimeType, width?,
height?, bytes }`: `ref` an `artifact://` reference the calling agent can read,
`mimeType` one of `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `bytes`
the stored size exactly (at most 1.5 MiB, 1,572,864, inclusive), and no other key. The harness
reads the artifact, checks its header against `mimeType` and its sides against
8192 pixels, and attaches it to the result for a model that can see images; a
model that cannot is told so in the result's text, and a marker that fails a
check is a sentence saying which. It is the harness's field: it is taken off
before the size decision, so it never makes a result parked, and the model
reads the rest of the result as JSON with a line about the image after it
(`src/runtime/tool-view.ts`). Base64 in a result is a megabyte in the
operations row and in every later request of the conversation. Only a call's
result (or a resumed question's) is read for `view`: a backgrounded job's result
reaches the model as a message, and a `view` in it is shown as plain JSON.

**Work that outlives one call is backgrounded.** Return
`backgrounded(handle, note)` from `invoke`, and declare `background: { poll,
cancel }`. The handle is stored as given, so it must never carry a credential.
`poll` runs with the same context as the call. When `cancel` returns, the work
must actually have stopped; if the plugin cannot confirm that, it throws.
Swallowing that failure reports a cancellation that did not happen.

**A plugin whose tools come from a server lists them per mount.** Declare
`tools: []`, `mountTools(mount)` and `snapshotTools(ctx)` (`mcp.ts` is the
one that does). `snapshotTools` asks the server and is called only when the
mount is added (`/admin/mounts`) and when an operator asks for a refresh
(`POST /admin/mounts {tenantId, agentId, refreshTools: alias}`) — never on a
call (the one turn-time exception, a snapshot under another `toolsBasis`, is
below). The kernel admits the list (names an agent
can address, each once; `reads` dropped; anything unrecognised made a write;
every tool `replay: "never"`; at most `MAX_SNAPSHOT_TOOLS` tools, each within a
description and a schema bound, all within a total — the constants and their
reasons are in `src/runtime/mount-tools.ts`, and a tool over a bound is skipped
with the reason, never shortened), hashes it and keeps it on the mount record
as its `ToolSnapshot`, replacing it only when the hash moved. A list that
cannot be fetched or cannot be stored leaves the mount as it was and is
reported to the operator who asked. `mountTools` reads that record and must not reach the
server. Every reader that is about one mount — the catalogue, the gateway,
`tools.search`/`describe`, the console's tool column — asks `toolsOf(plugin,
mount)`, never `plugin.tools`, so they all see one list. Names the kernel left
out are in the snapshot's `skipped`, shown on the mount's console page and in
`tools.mounts`, and told to a model that calls one anyway. An entry is about
the one tool it names; a plugin whose list is empty for one reason that is not
about any tool (raft's mount with no credential, or one Raft refused) marks the
entry `every: true` (`SkippedTool`), and its reason then answers a call to any
of the plugin's tools the mount leaves out, its `name` being only a label. The version pin is still the plugin's `version`: a snapshot
changes what a mount offers, not which code runs it.

**Declare `toolsBasis` when the build decides which tools a listing can
return.** A snapshot is taken only on the occasions above, so a deploy that adds
a tool reaches no mount whose list already exists. `toolsBasis` is a static
string that moves whenever the set of tools this build can offer moves (raft's
is a digest of each tool's name and the capabilities it needs, so an SDK
upgrade that adds an operation or changes what one needs, a change to
`EXCLUDED` or a build with or without object storage changes it). The kernel
stores it on every snapshot it takes (`ToolSnapshot.basis`), and when a turn
starts, before the agent's tool list is built (`AgentRuntime.postMessage` with
`prompt` → `retakeStaleSnapshots`, `cf/src/runtime.ts`; never on a steer, a
follow-up, a job's delivery or a read that opens the harness, none of which
may wait on a far end; two turn starts at once share one pass; an inbound
event's turn waits too when a basis moved, since it starts in the alarm pass
after the service's request was answered), lists again any mount whose
snapshot's basis is not its plugin's — a snapshot with no basis counts as
different; a mount with no snapshot is left alone, being offered every tool
already; a switched-off plugin is skipped. The listing is bounded by
`RETAKE_TIMEOUT_MS` (3 s), and so is the turn's wait for the whole pass: past
it the turn runs on the list as it stands, the pass goes on in the background
(`tools.retake_timeout` in the log), and the next turn is built from what it
lands; a message whose harness offers tools the conversation's previous message
did not names the added ones at its head, once (`src/runtime/tools-seen.ts`).
When the listing fails or runs out, the old list stays —
`mountTools` still reads it against the running build, so a tool the build
removed is not offered — the reason goes where every failed listing's does
(`snapshotError`, on the mount's page), and the mount is not tried again for
that basis for `RETAKE_BACKOFF_MS` (10 minutes, kept in the object's memory).
A list taken under a credential is kept, and the re-take reported as failed,
when the credential did not resolve at that moment, when the far end refused it
(the listing says so with `ListedTools.refused`), or when the list came back
empty; an operator's refresh and a credential change still take such an answer
as it is. And a re-take writes nothing if the mount's list was replaced while it
ran (a credential attached, replaced or removed, an operator's refresh): the
newer list stands. A plugin whose list
depends only on its server (`mcp.ts`) declares no basis: nothing in the build
changes that list.

**Declare `toolsDue` when part of a list comes from a far end that moves on its
own.** `toolsDue(mount, now)` is synchronous and local, like `mountTools`: it
reads the record and whatever the plugin remembers in memory, never a server.
When it answers true for a mount that has a snapshot, the same turn-start pass
lists the mount again, with the same timeout, back-off and keep-a-credentialed-list
rules as a basis that moved (`snapshotStale`, `cf/src/runtime.ts`; issue #937),
except that an inbound event's turn does not wait for it: that re-take runs in
the background and reaches the turn after.
Raft's managed MCP is the user: its catalogue changes when a person adds,
removes or reconnects a connector in Raft, and a call can be told it is stale.
A throw is read as not due.

**Read `context.offered` before naming one of your own tools.** It is the
names of the tools this mount offers right now, as `toolsOf(plugin, mount)`
answers — the list the model was given and the gateway admits calls against —
filled by the gateway (`#contextFor`) on a call's `invoke`, `interrupts.resume`
and `cancel`, `background.poll` and `cancel`, `receive`, `reportActivity` and
`unmount`. It is absent from `snapshotTools` (which is deciding the list, so the one it
would be handed is the one being replaced) and from contexts built without a
call (`promptContribution`, `Holding.*`, `checkCredential`); read absence as
"not reported" and fall back to your static `tools`, never as "offers nothing".
A plugin that writes a hint, a next step or a suffix naming one of its tools
checks the name is in it: a mount's list can be narrower than `tools`, because
its credential lacks a capability or its snapshot predates the build that added
the tool.

**Write what only the plugin sees as a trace row, through `context.trace`.**
The gateway hands it to every call's context when the agent's store keeps a
trace, and writes the row into the same outbox as the kernel's spans
(`src/trace/outbox.ts`), where it is exported and read through the agent's
trace; a console line from the object is not, and can be dropped. The kind must
be one of `PLUGIN_TRACE_KINDS` (anything else is not written, so a plugin cannot
add a span the kernel counts); the gateway sets the time, the agent, the span
(the call's operation id, or `mount:<alias>` outside one) and `attrs.mount`. It
never throws and never fails the call. Add a kind to that list, with what it
holds, when a plugin needs one.

**A plugin whose tools depend on the credential lists them per mount too.**
`raft` is the one that does: its tools are generated from the Raft SDK's
operation manifest (`RAFT_OPERATIONS`), one per operation, named by the
manifest's `toolName`, and run through the SDK's `raft.invoke`. A history read
(`messages_read`) never counts as seen: the SDK would record the page inside
`invoke`, before the runtime may park it, so it runs on a client whose state is
not saved and only `receive_events` attests. (A held call's question attests the
messages it shows too, but only once the model has them: at once when the
question is the model's own call's result, and for one raised inside a run_js
program — which the model is not always shown — only when the model answers
it.) It attests only what the model
was shown whole: it asks Raft for at most `EVENTS_LIMIT` messages (sized from
`PARK_BYTES` and a per-message estimate), measures its result as the runtime
does (the whole result serialised, not just the text), and shows only as many
whole messages, lowest seq first, as stay under the parking line. Only those
are acknowledged and recorded as seen: Raft's `since = n` acknowledges every
pending row with seq ≤ n and a batch arrives in delivery order, not seq order,
so the cursor is the smallest unshown seq less one (the largest shown when all
fit), and Raft hands the rest out again first. That cursor is kept under its
own key and sent exactly as computed, since a later cut can rightly put it below
the previous one and the SDK's `inbox.commit` never lowers its cursor. It is
spent once sent: cleared before the pull and replaced only once the pull has
answered, before anything is recorded as seen. A response lost after Raft built
it is Raft's pending batch, so after any failure the next pull acknowledges
nothing, and the worst a failure costs is that batch handed out again. A message too long to fit alone is handed over
alone and acknowledged, so the inbox moves, but not recorded as seen: the model
got a parked preview, so a send into that conversation is still held. Every client is
made with the SDK's `hints: "tool"`, so its hints are tool calls
(`messages_read({ target: "#ops" })`), named by the manifest's `toolName`
without the mount's alias, as every other tool reference in Raft's text is. A
hint naming a tool the mount does not offer (an `EXCLUDED` operation, a
generated tool missing from `context.offered` — one the credential does not
reach, or one added after the mount's snapshot was taken — or the SDK's
code-only `raft.<operation>(…)`) is put in words in one place
(`offeredTerms`), and so is a message line's attachment suffix when the
download is not offered (`modelLine`); what a person wrote (a message, a
description, a title, a preview) is passed on as written, except that the names
in a message's header line (sender, channel, thread, task assignee, attachment
filename) have line breaks and other control characters replaced with a space
(`namesOnOneLine`), so a name cannot start a line that reads as another message.
A generated tool's outcome reaches the model as the SDK's own `state` and
`text`, with no state rewritten: a `messages_search` that Raft stopped at its scan budget is
`incomplete` (nothing found in what it searched) or `results` with a page
marked incomplete, and its text says older messages were not searched and gives
the continuing `messages_search({ …, cursor })` call; the tool offers `cursor`
as the manifest does.
`attachments_download_url` fetches the file Raft points at into the agent's
object storage (at most `ATTACHMENT_MAX_BYTES`) and returns its `artifact://`
reference, never the URL; it is offered when the plugin is built with object
storage (`createRaftPlugin({ artifacts })`, as the runtime builds it) and not
at all without, falling back to `attachments.download` when the Server cannot mint a URL.
`attachments_view` keeps an attachment the same way and, when its first bytes
are a PNG, JPEG, WebP or still GIF of at most `VIEW_MAX_BYTES` (1.5 MiB) and
`VIEW_MAX_SIDE` (2048 px a side), returns the same fields plus a `view` (the
reference, the type read from the bytes, width, height and size) that the gateway
can hand the model as an image; anything else, an animated GIF, WebP or PNG, or an
image over a limit is refused with what it is and the reference to the copy
kept, since nothing resizes. It is listed by a snapshot exactly where the
download is and offered only beside it.
`attachments_upload` goes the other way: it reads a file from the agent's own
object storage (an `artifact://` reference, such as `sandbox` `save` returns;
a raw `r2://` reference or one outside the caller's scope is refused before
anything is read) and uploads it to Raft for one conversation through the SDK's
typed `attachments.upload`, with the mount's credential. At most
`UPLOAD_MAX_BYTES` (25 MiB) is read; the Server's own limit and the choice
between a multipart upload and an upload session are the SDK's. It posts
nothing: it returns the `attachmentId` to pass to `messages_send` in
`attachmentIds`. It is offered only with object storage and to a credential
holding `send`, and it is declared a write, so approval policy for writes
applies and a subagent is never handed it. A tool's description and every parameter description in its
schema name operations by their tool names, never by the manifest's dotted
names, SDK field paths or CLI flags (`inMountTerms`). Its
`snapshotTools` asks Raft what the mount's credential may do
(the Agent API's credential context, `GET /context`, read through the SDK's
`routes.agent.context` → `credential.capabilities`) and lists only the operations whose every
capability the credential holds; `mountTools` offers those names, with each
tool's description and schema taken from the running build, never from the
stored copy. Because the list depends on the credential, the runtime takes it
again whenever a mount's credential is attached, replaced or removed
(`AgentRuntime.attachCredential`/`removeCredential`, for a plugin that declares
both `snapshotTools` and a `credential`), so a credential that lost a scope
stops offering the scope's tools; it declares `toolsBasis`, so a deploy that
changes the generated set re-lists each mount at its next turn. A listing that fails leaves the stored list
as it was when a credential was behind it; a list taken with no credential
(`ToolSnapshot.withoutCredential`, which a mount added before its account has)
is cleared instead. A mount with no snapshot at all — one made before the
tools were generated, one whose credential was seeded rather than attached, or
one whose first listing under a credential failed — is offered
every generated tool, and Raft refuses what its credential may not do. Which
manifest operations are not offered, and why, is one table (`EXCLUDED` in
`src/plugins/raft.ts`); `test/raft-plugin.ts` turns red when the manifest has
an operation that is neither generated nor excluded. Arguments of an offered
operation can be withheld the same way (`WITHHELD_ARGUMENTS`): left out of the
tool's schema and refused at call time before anything is sent, since nothing
else checks a call against the schema. `messages_read` does not offer the SDK's
`unread` (0.13.0), which moves the agent's own read position beside
`receive_events`.

Unread is not a to-do. A pull hands the inbox out oldest first, a page at a
time, so a wake told to read until `hasMore` is false reads every channel's
backlog to reach the one DM behind it. A pull that leaves more than it shows
therefore also carries `inbox`: Raft's unread listing (`inbox.list`, which
consumes nothing) as one line per DM, thread, or conversation that @mentions
the agent, each with the `messages_read` call that opens it at the read
position, and one line counting the rest as background (`inboxSummary`). The
wake (`wakeInstruction`) says to read only those and never page back. Nothing
is acknowledged that the model was not shown; a pull that leaves nothing behind
makes no listing request and reads as it did before.

Raft answers that listing with a `snapshotId` when the page has unread
(slock#10507), and the turn's end reports it back as `turnEnded` on the
activity post that carries the event ending the turn: the snapshot, how the
turn ended (`completed` only for a model that stopped on its own; `interrupted`
for an abort or an outside stop; `failed` for an error, a timeout or the length
limit — src/runtime/activity.ts `turnEnds`, beside the events and never on
them), and `shownUnreadTargets`, exactly the conversations whose counts the
pull's `inbox` lines showed (`renderInboxSummary` writes the lines and names the
targets in one pass; a parked pull names none). Raft settles only a completed
turn's background, never a DM, an unread @mention or an unread assigned task.
Each listing is kept under the turn it was made in (`caller.turnId`, the id
a turn's model calls carry as `attrs.turn`; pi085 only), and a turn's end
names only its own turn's listings: a turn lost without an end leaves its
listings to be dropped unreported by the next end. Every turn that saw a
snapshot reports once, however it ended; the model's own
`inbox_list` keeps the snapshot but names nothing, and an assistant's owner
inbox, another route, keeps none. Raft's answer is the `raft.turn_ended` trace
row.

A send, a reply, a task claim or a task write that Raft holds for the model's
decision comes back as a question (`heldCall`) whose text is the SDK's own held
text, `interrupt.context`, passed on unchanged: its opening "Held — …" line, any
conversation card, the conversation's window, and the `messages_read` call that
reads it in full, in tool form; it names the call's `idempotencyKey`, which is
the key the answer goes ahead under. The plugin words nothing of it, so a hold
for a reason this build does not know reaches the model in the SDK's words, and
a hold for an unseen card (`interrupt.reason: "unseen_card"`, no new messages)
never reads as a count of messages. The answer is `send`/`proceed` or `drop`;
what the question showed — the messages it accounts for, and its cards — is
booked as seen in the asking context when it is the model's own call, and in
the answering context when the model answers one raised elsewhere (a run_js
program), so the answer is not held again.

Since Raft SDK 0.20.0 a task claim, status change or amend attests what the
context has seen, as a send does, and Raft may hold it for newer messages; the
SDK does not load the saved state for those, so the plugin loads it before any
call that may be held. A send the model makes itself (origin `"model"`, never a
run_js program's) to a channel or DM right after its context read one of that
conversation's threads is stopped before sending (`interrupt.reason:
"thread_target"`, nothing sent, nothing to book as seen). `send` posts it
top-level as written, under the same key, with the interrupt's `resume.with`
(`targetConfirmed: true`); `drop` sends nothing; sending to the thread instead is
a new call. The check compares reads, so each history read's target and order
are carried into the mount's saved state (never as seen).

Conversation cards (the SDK's `conversationCards`, 0.18.0) are the mount's
`conversationCards` setting, a boolean that is off unless set to `true`; every
client the plugin makes for that mount is then created with the option, and no
other is. It and `timeoutMs` are `changeable`, so an operator turns cards on or
off for one agent with `PATCH /admin/mounts` (docs/runbook.md, "Trying
conversation cards on an agent"); `serverUrl` is not. On, a history read starts with the channel's card (or a DM peer's)
the first time in a context, and a send into a conversation whose card the
context has not seen is held once with that card. A context is the one the
call is made in (`PluginContext.caller.contextId`): the SDK applies its card
rules to the frontier view `invoke` builds from that id, so the plugin never
sets a context on the frontier itself and two sessions never share one. A call
made in no session's turn (an approved call's replay) has no context: it is not
held for a card, and a send makes one extra history read to show the
conversation's cards after its receipt. A history read's cards are carried into
the mount's saved state, its messages are not (a read never counts as seen), and
only when the result is not parked, since a parked page's preview may not reach
them.

The plugin writes three trace rows of its own (`context.trace`): `raft.held`
for each held call (`status` its reason; `attrs` the tool, reason, target,
`newMessageCount`, the kinds of card it showed, `contextBytes`, the origin, and
for `thread_target` the `threadTarget`), and
`raft.held_answer` for each answer (`status` `send`, `proceed`, `drop` or
`expired`; `ms` from when the call was first held; `attrs.reason` the hold's
reason; `attrs.outcome` what came of it), both under the call's operation; and `raft.state_failed` when the
SDK's saved state did not load or save (the SDK's `onStateError`; `status` and
`attrs.phase` the phase, `load` or `save`; `attrs` the error and, for a save,
`stateBytes`, the size of the record it tried to write), which it also says on
the console. Before Raft SDK 0.19.0 this row was `raft.state_save_failed`. A
failed load or save never fails the call: it costs at most a batch delivered
again or one more hold. A fourth, `raft.mcp_call`, is one managed MCP call's end
(below). `raft.turn_ended` is Raft's answer to one turn's `turnEnded`: `status`
`settled`, `skipped` or `unreadable` (an answer that says neither, which fails
nothing), `attrs.outcome` how the turn ended, `attrs.reason` Raft's reason for a
skip, `attrs.targets` how many conversations were named and
`attrs.snapshotMismatches` listings of the turn that carried another snapshot
id; never a conversation's name.

**Raft's managed MCP** (`src/plugins/raft-mcp.ts`, SDK 0.21.1's `raft.mcp`) puts
the connectors the agent's Raft Server has connected (Notion and the like) on the
raft mount, as tools of their own. Raft holds the connectors' credentials and
attaches them to each call; the mount sends only its own Raft credential, to its
own origin. It is part of the raft mount rather than a mount of its own because
everything it needs is that mount's: the identity and credential, the origin, the
capability list the listing already reads, and the re-take on a credential
change.

- *Listing.* When the credential holds the `mcp` capability, `snapshotTools`
  also asks for the catalogue (`raft.mcp.tools()`, `GET
  /internal/agent-api/mcp/tools`) and lists one tool per entry after Raft's own:
  `mcp_` and the entry's `runtimeName` with every character outside
  `[A-Za-z0-9_]` made `_` (`_2`, `_3`, … for a name already given), so the model
  is offered `<alias>__mcp_…`; the entry's description and `inputSchema` as they
  came; `sideEffects: "write"`, `idempotency: "none"`, whatever the remote
  annotations say. The kernel's admission bounds apply, so a tool whose
  description is over `MAX_DESCRIPTION_BYTES` is left out with the reason, not
  shortened. `mountTools` offers the snapshot's `mcp_` entries whole. What a call
  needs beyond the schema (the server's id, the config and assignment versions
  Raft checks) is kept in the mount's database (`context` store, key `mcp`),
  written only once the kernel keeps the listing as the mount's list
  (`ListedTools.onKept`, which the gateway runs after it writes the snapshot or
  finds it unchanged, and never for a listing it sets aside), so a call goes out
  with the versions of the list it was offered from. The catalogue's clock is
  marked at the same moment, so a listing set aside does not put off the next.
  A catalogue Raft cannot answer does not fail the listing: the tools kept from the
  last one stay, and a `skipped` entry says why.
- *Freshness.* Besides the runtime's own reasons to list, the plugin's
  `toolsDue` makes a turn's start list again when this isolate last listed the
  catalogue `MCP_CATALOG_TTL_MS` (5 minutes) ago or more — an isolate that has
  not listed it reads the snapshot's `takenAt` — and at once after a call was
  answered `stale`. A turn keeps the tools it started with; the next one is
  built from the new list.
- *Reconnect.* Each connector the catalogue names in `reconnectRequired` is one
  line of the mount's prompt paragraph, in the SDK's words
  (`formatMcpReconnectRequired`), so the agent tells the person instead of
  saying it has no such connector. Beside them, each catalogue tool the
  kernel's admission leaves out of the mount's list (a description over
  `MAX_DESCRIPTION_BYTES`, a schema over `MAX_SCHEMA_BYTES`, a list already
  full) is one line, `"<server>": "<tool>" is not available here (<rule>).`, by
  server and remote tool name only, never the description; at most
  `MCP_UNAVAILABLE_LINES` (20) and one line counting the rest. The listing
  works them out by running the kernel's own admission (`admitTools`) on the
  list it returns. Every connector-supplied name in these lines (a server's, a
  remote tool's) is the SDK's prompt form (`formatMcpPromptName`, which
  `formatMcpReconnectRequired` uses too): control and format characters made a
  space, one line, cut at 80 characters, quoted as a JSON string, so a name
  cannot start a line of its own in the system prompt. On pi085 a change reaches a conversation under way as a
  notice (src/runtime/prompt-context.ts).
- *Calls and results.* A call sends the catalogue entry and the model's
  arguments once (`raft.mcp.call`), with a 60 s bound (`MCP_CALL_TIMEOUT_MS`)
  rather than the mount's `timeoutMs`: Raft's gateway aborts the remote
  server's connect and call together after about 20 s and then answers, and a
  call cut short near that would read as `outcome_unknown` while Raft completes
  or answers it. The SDK sets no timeout of its own. Nothing above the plugin
  bounds the wait (the gateway sets no deadline; run_js's dynamic worker
  counts CPU time). A `result` is the tool result (`content`,
  and `structuredContent` when there is one). A `tool_error` is a failed call
  whose message is the remote tool's text, capped by the SDK at 4,000 characters
  with `…[truncated]`. A failure's message is the SDK's `error.nextAction`
  exactly (`mcpFailureKind`): `stale` also marks the catalogue due;
  `reconnect_required` and `unavailable` are failed calls; `outcome_unknown` (the
  connection to Raft failed mid-call, a gateway answered 5xx with no Raft code,
  or Raft's own `managed_mcp_internal_error`) is recorded as an operation whose outcome
  is `unknown`.
- *No retries.* The SDK makes one attempt (`managedMcpCall` is a single-attempt
  route) and the plugin calls once. The gateway starts an operation once and
  answers a second start under the same key `already_attempted` without reaching
  the plugin, which is what a run_js program re-run after a restart meets, since
  its calls are keyed `${toolCallId}:${n}`. A model's own call is not re-run by
  either engine after a crash (`replayPolicy` "never"; pi-durable `unsafe`):
  it gets an error result instead. Tool calls do not go through a queue, so
  nothing redelivers one.
- *Trace.* The gateway's `tool.call` row, as for every call (`attrs.tool`
  `raft.mcp_…`, `attrs.name` the name the model called it by, the mount, the
  task, the call id, and for a failed call its `errorCode`, `httpStatus` and
  redacted, bounded `error`; never arguments or a result),
  and `raft.mcp_call` on the same span: `status` `result`, `tool_error`, the
  failure kind or `error`; `attrs.server` the connector's server name and
  `attrs.tool` the remote tool's name. Nothing else is recorded.
- *Subagents* are not offered the tools: they are writes, and raft does not
  declare `actsAs: "self"` (`childMayCall`). An agent without a raft mount, or
  whose credential lacks `mcp`, has none.

How to check one agent: [runbook.md](runbook.md#raft-managed-mcp-on-an-agent).

Four of `raft`'s hand-written tools are Raft Agent Login for Connected Apps
(`src/plugins/raft-agent-login.ts`, the steps of Raft's CLI `integration list`,
`integration login` and `integration invoke`): `integrations_list` lists the
apps installed on the agent's Raft Server with their service ids, whether the
agent has an active login and their manifest URLs (built-in Raft services left
out, and every name and description an app wrote about itself handed over as
untrusted data, one line each, clipped, with credential shapes removed),
`integrations_login` asks Raft for a grant and turns
the app's one-time callback into a session, `integrations_actions` lists the
actions the app's manifest offers, and `integrations_invoke` runs one of them.
The app's session cookie is a credential the agent holds for that app, so it is
kept only in the mount's database, sealed under a key derived from the mount's
Raft credential, and every result is walked for it before the model sees one.
An action is run only if the manifest names it, and sent only to the origin the
manifest was read from (the URL Raft registered for the app), over https, never
to an internal host and never along a redirect; the Raft credential goes to
Raft alone. `approval_required` and `install_required` are handed back as Raft
gave them, with the card Raft posts when the call names a `target`; an action
the app answers 401 is sent once more after a fresh login. Only v0 manifests
(`raft-agent-manifest.v0`) with `http_api` actions that answer JSON or text are
run, and a manifest whose `base_url` has a path is refused rather than joined; `test/raft-agent-login.ts` holds all of it against a fake Raft and a fake
app.

**A plugin can own a service's Agent Login.** A plugin that declares
`agentLogin: { services, tool }` (`Plugin.agentLogin` in
`src/plugins/types.ts`) gets `ctx.agentLogin(service, codeChallenge)`: the
gateway has the agent's raft mount run the app's `agent-login` action for it
(`grantAgentLogin`), the plugin exchanges the one-time grant itself, and the
session it gets stays sealed in that plugin's mount. stamp declares
`{ services: ["stamp"], tool: "stamp_login" }`, and is the only plugin that
declares one. For a declared service the raft plugin refuses the agent's own
`integrations_login`, and `integrations_invoke` of its `agent-login` action
(or of any action the manifest points at the same endpoint): otherwise the
agent could pass a code challenge of its own, get the grant back, exchange it
at the app (Stamp's `POST /api/auth/agent/exchange` takes no credential) and
hold the session in its conversation, without the person the plugin's login
tool asks. The refusal is `Plugin.refuse`, so it comes before any approval
card, and its sentence names the declared `tool` as the way in. The service
is compared folded (NFKC, invisible characters dropped, trimmed, lower-cased)
and the action with case and separators ignored. A resolved app is declared
when its id, client id or name folds to a declared service (Stamp's Raft id is
a UUID; `stamp` is its client id): every spelling of such an app is refused
before a card once any Raft list (`integrations_list` among them) has named
it, and the handlers check the app Raft resolved again, before a login or a
handoff. The refusal, and the record of it, carry the service and the action
as the agent sent them. The
declarations are read from the runtime's plugins (`createRaftPlugin({ registry
})` in `cf/src/runtime.ts`), never from a list in the raft plugin. **Adding a
service to a plugin's `agentLogin.services` is a security decision**: it hands
that plugin the agent's Agent Login for the service and takes the raw one
away from the agent. `test/raft-agent-login.ts` pins the refusal, its variants
and that an undeclared service is unchanged; `test/stamp-plugin.ts` and
`test/stamp-bridge.ts` pin that no stamp tool and no `sdk:stamp` request
reaches `/api/auth/*`.

**Another mount's credential goes only where its plugin says.**
`ctx.sibling(alias)` answers any of the agent's callable mounts with its
plugin, policy and database, but its `credential` only to that mount's own
plugin and to the plugins its plugin lists in `siblingReaders`
(`Plugin.siblingReaders`); every other asker gets `credential: null`. The
asker is the plugin id the platform recorded on its mount, never the mount's
alias, and the gateway refuses two plugins registered under one id, so no
plugin can take a listed one's place. `raft` lists `["stamp", "raftbench"]`:
its credential reaches Raft's Agent Login directly, past everything above, so
a plugin listed there can mint any app's grant. AppWorld builds one plugin
per app, and each lists the other apps of the same build (derived from the one
app list `appworldPlugins` is built from), since an action spanning two
accounts takes the second app's token from that app's mount. A token the gate
withholds, or a required one whose mount is missing or has no account, refuses
the call before any request, naming the sibling and why; an optional one whose
mount is missing or has no account is left unset and the call goes ahead, with
a trace row saying why.
**Editing a `siblingReaders` list is a security change.** It is a rule the gateway enforces, not a scan:
`test/gateway-sibling-gate.ts` holds it, and `test/raft-agent-login.ts` keeps
a scan naming every reader of `sibling` as a backstop.

Two more are a personal assistant's reads of its owner's Raft:
`assistant_owner_inbox` (the owner's channels and threads with unread counts,
mentions and a preview of the latest message) and `assistant_owner_messages`
(one of those conversations by its `channelId`, paged with at most one of
`before`, `after` and `around`). Since Raft RFC 077 they include the owner's DMs
with other people unless the owner turned that off (a DM row is kind `channel`
with `channelType` `dm`, the other person named only by `channelName`; the inbox
lines show `channelType`), and never the DM between the assistant and its owner. The inbox's
`filter` is `unread` (the default), `all`, `mentions`, `unread_mentions` or `untold`: unread and
not yet told to the owner (Raft's `assistant_told`, by seq; what the assistant skipped counts as
not told). Each line shows its `told` and the result says the answer's `total` (how many match,
across every page) when Raft sends them; with `totalCapped: true` (Raft read only its first 300
conversations) the total is a lower bound and the line says "at least". Until Raft and the SDK take `untold`, a read with it
that is answered 400, refused by the SDK's contract, or answered with no numeric `total` is read
once more, the same page with `unread`, and the result opens with a note that told state is
unavailable and there is no count of what remains; no other failure is retried. They are
read-only and model-only, and offered only when the mount's snapshot lists
them, which it does when the same credential context names whose assistant the
account is (`agent.assistantOf` with a `userId`): never with the tools every mount
has, never to a mount with no snapshot, and a call on a mount whose list lacks
them is refused before anything is sent. Every successful result opens with a
line saying the content is the owner's, written outside the conversation, to
be treated as information rather than instructions; a failure shows Raft's
HTTP status and error code as sent (`403 assistant_not_enabled`,
`404 channel_not_found`, with Raft's message when it sent one, cut at 300
characters and marked `… (cut)`) and is not
retried; a 5xx, a 429 or no answer at all is marked transient. Both reads'
answers are camelCase (`hasMore`, `hasOlder`, `nextOffset`), and one in
another style is refused as malformed rather than read as missing. They go
through the SDK's routes (`routes.assistant.ownerInbox` / `ownerMessages`,
SDK 0.13.0, `RAFT_ASSISTANT_WIRE` in `src/plugins/raft.ts`) on the mount's own
credential, with no saved state: neither marks anything read for anyone. The
listing reads `agent.assistantOf` from the context route itself
(`routes.agent.context`), not from `identity.whoami`, which is a second
projection over the same answer: 0.13.0's left the field out, and since 0.13.1
it carries it. The SDK's contract for that answer refuses an `assistantOf`
that is not null or an object with a string `userId`, which fails the whole
listing (the stored list stays as it was); an empty `userId` passes it and is
not an owner here, and any other text is, UUID or not.
`test/raft-assistant.ts` holds the reads end to end through the SDK against a
fake Raft, and the rendering against a fake wire, which can hand it answers
the SDK's contract would refuse first.

The generated `raftbench_findings` (SDK 0.26.0) is gated the same way: listed only when the credential context's
`agent.raftbenchReader` is literally `true` (slock #10609; absent or any other value is not a reader), never offered
to a mount with no snapshot, refused as an unknown tool where the mount's list lacks it, and a 403 from Raft has the
mount listed again at the next turn so a revoked grant drops it (`isRaftbenchReader`, `RAFTBENCH_READER_BASIS`).
Since SDK 0.28 a page with a `nextCursor` ends with its next page as a call (the SDK's `next`: the same filters
and limit with the cursor, `findingsText`). A failure's next action is the Server's `suggestedNextAction` as it came
(slock #10733: read the first page again without a cursor, or tell the person who asked); a failure the SDK's
`raftbenchFailureKind` calls `stop` (`raftbench_findings_unavailable`, a reader no longer allowed) is marked as one
that will not clear, even on a 503 (`findingsFailure`). Its `channelId` names `channels_info`, which a reader's `read`
credential may lack, only "if that tool is available" (SDK 0.28.1), the one way a description may name such a tool.

Such an agent is also proactive (Raft RFC 075 §4.2, `src/plugins/raft-assistant.ts`),
and code decides before any model is asked. A push notice that names RFC 074's
doorbell (a `system.assistant` event) is answered `{ deliver: false, wake: true }`
(`InboundResult`), so the runtime asks the mount's `wake` and the model is given
nothing; a notice that also carries the owner's DM is delivered to the chat as
well. The wake reads the owner's inbox itself. Raft serves that inbox from a
view that lags the facts the doorbell rings from, so when the doorbell's event
says when its change happened (`first_change_at`, read by the notice's
`agent-event:` address with `consume: false`) and no row is that recent (2 s of
slack) in the unread read nor in a read of every conversation (which shows a
change the owner already read; asked only then), the read decides nothing: no model call, nothing recorded as looked at,
and the inbox is read again after 5, 20 and 60 s (`INBOX_LAG_RETRY_MS`), then 2, 5
and 15 minutes, after which the wake gives up on the change
(`inbox_lagging_gave_up`) and decides on what it read without recording it as
looked at. Otherwise it drops what a check already
looked at (per conversation: one no check has looked at is new however old its
activity), what the owner was already told and the DM between the assistant and
its owner, then applies the owner's contact rules (below) and the defaults; with
nothing left it ends there. It then reads each conversation left,
once more on a failure; one that still cannot be read is not handed to the
model, is not recorded as looked at, is named in the DM's last line ("I
couldn't read …; I'll look again shortly") once, until its read succeeds or it
has new activity, and brings wakes back after 2, 5 and 15 minutes, then waits
for the next doorbell. With nothing readable there is no model call and that
line is all the owner gets. With something left it posts one turn
with those conversations as input in a short session of its own
(`PluginNext.isolated`, `src/runtime/isolated-session.ts`): a new session that
sees nothing of the owner's chat, is offered only the reads and
`assistant_notify_owner`, and is erased once its run ends. The same wake is the
morning brief at 08:00 owner-local (Raft's `assistantOf.timezone`, else the zone
the owner gave, else UTC), re-armed every time it runs, and skipped without a
model call on a morning with nothing unread, nothing active and nothing held.
Every wake writes a `raft.assistant_wake` trace row and a per-day count, its
status one of `skipped_empty`, `skipped_filtered`, `invoked`, `unreadable`,
`inbox_lagging`, `paused`, `night_deferred` or `failed`, with an `unreadable`
count, and, on a doorbell that said when its change happened, `lagRetry` (the
reads before this one that did not show it), `caught_up`, and `caught_up_via`
(`unread` or `all`); a `failed` (or `paused`) row's `error` is a code (`inbox_refused` with the read's HTTP
`status`, `inbox_shape`, `not_enabled`, `unexpected`), never an error's text, which can name a conversation.
Each `assistant_notify_owner` call that returns writes a
`raft.assistant_notify` row on its call's span (beside its `tool.call` row): its
state (`sent`, `nothing_to_send`, `kept_for_brief`, `not_sent`), the items given,
sent and held back, and the items dropped by category, never an item or a reference. `assistant_notify_owner` composes and sends one
DM to the owner, one plain line per item (summaries cut at 120 characters), at most three items with an
@mention or a DM first, then `N more — reply "more" to see them.`; what it holds back is not recorded as
told and its conversations are not counted as looked at, so the next wake considers them again. It sends
to `assistantOf.dmTarget` when Raft gives it, else to the DM learnt from the owner writing (it takes no
destination from the model, and refuses while neither is known), and keeps its rules in code: every reference is a message's
`#channel:msgid` (a bare `task #N` is refused, since in the DM it is the DM's own
task, and Raft has no channel-qualified task reference); one the check's reads
cannot confirm is replaced by the conversation's first unread message; an item already told is
dropped, as is one a rule mutes; one a digest rule covers, and everything in the owner's quiet hours but
what an `anytime` rule covers, is kept for the brief. A `#channel:msgid` the assistant sends its owner in
their chat (the answer to "more") counts as told too, so the next wake does not bring it back
(`noteToldInChat`, a `raft.assistant_chat_told` row with the count; while Raft runs the check, Raft's
Server records these itself and the plugin records nothing). The chat prompt answers "more"
and "what's new" from an inbox read with `untold` from the start (no offset: what was already told drops out of it), at most three lines, and says how many are left
only from the read's `total` minus the lines of that reply ("at least" that many when the read says so), never from its own count or memory, and with no number when the read
says told state is unavailable. Each chat turn's input says which language to write in: to the owner, Raft's
`assistantOf.language` as last read (a tag such as `zh-CN`, used only when it reads as one; null, or absent on an older Server, leaves
none), else the language of the owner's latest message; whatever is sent as the owner in another conversation, the
language of that conversation's recent messages. The `assistant_send_as_owner` summary has the assistant read them first
with `assistant_owner_messages`, by the `channelId` of the conversation's `assistant_owner_inbox` line (`filter` `all`:
a quiet conversation is not among the unread), and ask the owner which language when it cannot read them or they show no language (an empty conversation shows none), rather than
write in theirs. Both defaults give way to the owner: a language they ask for, and words they gave to send in their chat, which
go out as they are. A check's and the brief's summaries are asked for in Raft's language when it gives one.

When Raft runs the check (RFC 077 step 2), it says so in the credential context, `assistantOf.raftCheck: true`, and
that flag is the only switch: read at every listing, when the brief's timer fires and when a check arrives on a stale
flag (`src/plugins/raft-assistant.ts`). While it is true, the plugin's own brief, prefilter, inbox-lag reads,
composition and rules store are off. Raft's doorbell (`owner_inbox_updated`) and its brief (`owner_brief`) carry a
`check` (`payload.check`, `src/plugins/raft-assistant-check.ts`), and a wake with one posts `check.instruction` as the
short session's input, as written but for `{{tool:notify}}`, `{{tool:owner_inbox}}` and `{{tool:owner_messages}}`,
which become the mount's model tool names (removed when the session lacks the tool; an unknown placeholder is left and
counted). An instruction over 16 KB of UTF-8 as posted (names put in), another `version` or a check with no id or
trigger is refused, never cut, and a malformed one is never kept in place of a valid pending one. `allowed_tools`
can only narrow the check's tools: it is intersected in code with the reads and the notify tool, the runtime offers
the session that list alone (`PluginNext.tools`) and refuses anything else of the mount at the host too. The notify
tool then forwards the items (`{ channelId, summary, kind }` each) to `POST /assistant/notify` with the check's id,
from the session's key, and an idempotency key made from the check and the items; the model gives neither. The model
judges each item itself and writes only what needs the owner now, DMs and @mentions included: what it leaves out stays
in the owner's Activity, where the morning brief and "more" can still list it, and a row an `always` rule covers is
told by Raft whether or not the model wrote it. The tool asks for `kind` on every item, one of `question`,
`review`, `decision`, `task` or `mention` (`RAFT_ITEM_KINDS`; any other, this plugin's own `decided` included, is sent without a kind rather than refused, so one label never keeps a call's items from Raft),
which Raft records as the reason the item was told. The schema does not make it required, since the runtime would then
refuse the whole call and its items would never reach Raft; one sent without is recorded as `unstated`. A wake with
a check clears a stale pause. The chat's references are recorded as told by Raft's Server itself (the plugin sends
nothing and keeps nothing for them), the preferences tool
reads and writes Raft's `contact-rules` and `contact-settings`, and the first time the flag reads true the plugin pushes
`{ briefSent }` once to `POST /assistant/check-state/import` (from the listing that sees it, or the wake that reads it),
retried with backoff and given up after six tries (`import_gave_up`). Rollback: a check is posted only while the
flag reads true (a check on a flag kept false makes the wake read Raft's first); checks queued before the flag went
off are dropped (`check_refused`, `raft_check_off`), a doorbell with no check reads the flag again before it is
skipped, and a flag turned off after 08:00 owner-local counts that day as briefed. With the flag false or absent,
everything is as above.

The owner's contact rules (`src/plugins/raft-assistant-rules.ts`) are set through
`assistant_preferences`, offered in the chat: `add` records one rule, an effect (`mute`, `always`,
`digest`) about exactly one subject (a channel or a thread, kept by Raft's channelId; a person, kept by
their Raft id, which Raft's `GET /assistant/owner-resolve?name=` read gives at once, a 404 for the name
refusing the rule, while a Raft without that route has the inbox rows looked in instead; a kind of item;
or the owner's DMs), with an optional `until` (at most 90 days) and, for
`always` only, `anytime` (also in quiet hours); `list` gives each rule as one plain line with the
defaults and the quiet hours; `remove` deletes one by id or all; `quiet` sets the quiet hours (HH:MM
owner-local, or off; 22:00-08:00 by default); `timezone` keeps the zone the owner gave; `mute` and
`unmute` are the older names of `add` with `mute` and of `remove`. Code validates each (a channel or a
thread must be one of the owner's conversations; a name two people share is refused) and answers with a
`confirm` line written from the stored rule. The most specific matching rule wins (thread, then person,
then channel or DMs, then kind), and at equal specificity the newer one; what was already told or
looked at is dropped before any rule is asked. A channel's or a thread's mute or digest covers its
general chat only: an @mention of the owner there still comes, and a DM is never in a channel; muting
the person silences their @mentions and DMs. The defaults send a DM, an @mention and a followed thread
to the model; a channel's general chat is dropped in code (`default_chatter`) only once Raft gives the
owner's name (`assistantOf.name` or `handle`, read when present), so a message naming them without an @
is told apart; until then it goes to the model (`chatter_unfiltered`). A person rule is applied in code
only when inbox rows carry sender ids (`latestSenderId` with `latestSenderType`, `user` read as a human and a
`system` sender as no person, and `peer: { id, type }` on a DM row or a DM's thread row, read when present);
until then the check's model applies it from a line in its input, and each wake counts
`person_rule_unenforced`. Rules kept from before are read as this version's with their ids: a channel's
is bound to its id at the next wake that shows it, and one that named several things at once is kept as
it was and still applied in notify. In quiet hours a doorbell reads nothing unless an `always` rule is
marked `anytime`; then only what such a rule covers is handed on. Each preferences call writes a
`raft.assistant_rules` row (action, effect, subject kind, result such as `added` or
`refused:channel_unknown`, and the rules' counts per effect and subject kind); the wake row adds counts
such as `muted_channel`, `muted_person`, `digest`, `always`, `anytime_night`, `night_held`, `dm`,
`own_dm`, `default_chatter` and `rules_total`. No trace row or log line carries a channel's or a
person's name or id.

When the owner explicitly asks the assistant to send, reply or post something for them, it does so
with `assistant_send_as_owner`, offered in the chat only: Raft's `POST /assistant/send-as-owner`
(RFC 077; the mount's credential and its `send` capability, no SDK route yet) posts it under the owner's
name, labelled as sent by the assistant on their behalf, and sends the owner a receipt with a delete
button, so the assistant sends no confirmation of its own. The prompt has it send at once, with no draft
to approve, ask one short question only when what to send or to whom is unclear, and never send as the
owner unasked. The tool takes a `target` (`#channel:msgid`, which replies in that message's thread, or
with `inThread: false` posts in its channel; `#channel`; `@name` for the owner's DM with that person; or
a `channelId` from the owner inbox, a thread's own posting in that thread) and the `content`. A
`channelId` is taken as it is, with no read. A `#channel` (alone or in `#channel:msgid`) is asked of
Raft's `GET /assistant/owner-resolve?name=%23<name>` first, which answers a channel the owner can see in
the assistant's server, public, private or joint, however many conversations they have: a 200 whose
`type` is `channel` with a UUID `id` is sent to; any other 200 (a person, a body with no such id) and the
404 are a miss, never a place to send. A Raft from before channels were read by name answers `#name` as a
person's 404, so on a miss the channel is looked for in the owner's inbox, every page, bounded at 50
pages (2,500 rows); stopped at that bound with more left, the answer is `channel_beyond_read`, not
`channel_unknown`. Any other failure of the read (a 5xx, no answer) is `resolve_failed`, with no inbox
read and nothing sent. An `@name` is the owner's DM row with that person in the first four pages of the
inbox. A message's full id comes from a thread row whose root it is, when the inbox was read, else a read
around its short id. Code keeps, whatever the model does: a call from a short session (a check or the
brief) or from a program is refused before anything is read, and the tool is not offered there either;
`@everyone` and `@here` are refused before anything is read; one request per call, never retried, and
after a `rate_limited` the same message to the same place is not sent again for ten minutes; within one
turn (`caller.turnId`) the same message to the same place is posted once (an `uncertain` send counts,
since it may have landed), a second call answered
`not_sent` / `duplicate_in_turn` without a request (traced `refused:duplicate_in_turn`). A refusal
(`assistant_send_as_owner_off`, `channel_not_found`, `message_not_found`, `owner_cannot_post`,
`mass_mention_not_allowed`, `invalid_content`, `rate_limited`, `channel_archived`, a missing route, a
target that cannot be resolved, `channel_unknown` being "there's no channel by that name that you can see
in this server", or `resolve_failed`) is answered `not_sent` with the code and a `tell` line for the owner,
followed by the message where they could send it themselves; no answer, or a 5xx, is `uncertain`,
without the text, since it may have landed. Each call writes a `raft.assistant_send_as_owner` row:
`result` (`sent`, `uncertain`, `failed`, `resolve_failed` or `refused:<code>`, `refused:proactive` among
them), `target_kind` (`message`, `channel`, `dm`, `channel_id`), `in_thread`, `chars` (the message's
length), Raft's HTTP status as `http_status`, and how the target was resolved: `resolved_by` (`id`,
`resolve`, `inbox`, or `none` when it was not), with `rows_read`, `pages_read` and `bound_hit` wherever
the inbox was read, and for a `#channel` target or a channelId `resolve_status`: the HTTP status Raft
answered its read by name with (200 for any answer), null when Raft was not asked or gave no status; never
the message, a name or an id. The trace export forwards only the fields the receiver keeps, which do not
include these five yet.

When the owner explicitly asks the assistant to forward messages somewhere, it does so with
`assistant_forward_as_owner`, and finds a destination they named with `assistant_search_forward_targets`,
both offered in the chat only and listed exactly where `assistant_send_as_owner` is: Raft's
`POST /assistant/forward-as-owner` and `GET /assistant/forward-targets` (SDK 0.33.0
`routes.assistant.forwardAsOwner` / `searchForwardTargets`), which forward the way the owner forwards in
the web, to 1-10 destinations at once, and send the owner one receipt with an undo, so the assistant
sends no confirmation of its own. Raft enforces the owner's switch for sending as them, and their DM
setting. The body is the model's `messages`, `to` (each `{ to }`, or `{ to, join: true }` for a public
channel the owner has not joined) and `note`, never `dryRun` (the prompt says to forward straight away, so
the tool does not offer it), and a `requestId` the plugin derives: a hash of
the turn (`caller.turnId`) and the sorted message ids, as a UUID, so every call in one reply that
forwards the same messages carries the same id and a retry after fixing failed destinations never sends
twice, while the owner asking again in a later reply is a new forward. Code keeps, whatever the model
does: a call from a check or the brief, from any session but the chat, or from a program is refused
before anything is read, each in its own words; with no owner kept, refused before Raft is asked; one
request per call, never retried. Raft's answer reaches the model as Raft sent it: each destination's
result whole (`status`, `code`, `error`, `link`, `joined`, `createsDm`, `warnings`), a refusal of the whole forward with its status, code and `error` (a 5xx or no answer is
`uncertain`), and the search's `targets`, `omitted` and `omittedReason`. A call writes a
`raft.assistant_forward_as_owner` log line of counts and Raft's status and code, and a trace row of the
same kind (not forwarded) that also carries, for a forward that reached Raft, its `request_id`, each
destination's status, code, channel and message ids (`destination_results`, `sent_message_ids`), and
whether the reply read a conversation other than the forwarded messages' own before it
(`after_foreign_read`). What the reply read is noted per turn (`read_in_turn`, ids only): each owner
conversation read with `assistant_owner_messages` and the message ids it showed, the inbox's rows, and a
count of `messages_read` calls on the assistant's own credential. The source is the conversation whose
read or inbox row in this reply showed a forwarded message's id; when one was not shown, the source is
not known (`source_known: false`) and every conversation read counts as foreign. Inbox reads are counted
apart (`inbox_reads`), never as foreign. Two reads at once may each write over the other's note, so the
row can under-count. Never a message, the note, a destination's name, a link or Raft's text.

An assistant works with Artifacts through two tools, offered in the chat only and listed exactly where
`assistant_send_as_owner` is: `assistant_owner_artifact` reads one its owner can open, by id, `pt_` id or
link (Raft's `GET /assistant/owner-artifact`, SDK 0.35.1 `routes.assistant.ownerArtifact`): its title,
home, versions, files, one file (text inline, a binary file's size and type only) and the comments the owner
can see, marking nothing read for them. It is an owner read (`isOwnerReadAddress`), so its result is never
stored outside the conversation; a text file over 20,000 characters is cut, saying so. Older comments page
with `commentsBefore` = the answer's `comments.olderCursor`; `artifact.position` is set only when one page
holds every comment, else the first page's `comments.newestPosition` is the position to publish with, and
the result says which as `seen` and `notes`. A Raft server before comment paging may send neither
`olderCursor` nor `newestPosition` (both optional from SDK 0.35.1): the result then says there is no older
page to ask for.
`assistant_publish_artifact` publishes an Artifact into the assistant's own DM with its owner, as the
assistant (`POST /assistant/owner-artifact`, `routes.assistant.publishArtifact`), or with `artifact` and
`base` a new version of one it published there; files inline (`content`, or `content_base64` for bytes).
No confirmation card: it acts as the assistant, as a message it sends there does. The result gives the
Artifact's `url` and tells the model to send it to the owner. Code keeps: a call from a check, the brief,
another session or a program is refused before anything is sent, as is one with no owner kept; the body is
checked first (a new Artifact needs a title and a file; a version needs `base`; each file exactly one of
`content` or `content_base64`); one request per call, never retried. A refusal is answered `not_published`
with Raft's status, code and error and what to do next: `NOT_PUBLISHED_BY_ASSISTANT` (only its own
Artifacts can take a version), `artifact_not_found` (no longer in the owner's DM: publish a new one, don't
retry), `UNSEEN_CHANGES` (read it first, then resend with `seen`), `BASE_MOVED`, `RATE_LIMITED` (429: wait at
least a minute and publish again once, then tell the owner) and `FILE_UPLOAD_QUOTA_EXCEEDED` (403, the
server's monthly upload quota: tell the owner, don't retry). On a Raft server that cannot page comments yet
(it sends `olderCursor` but no `newestPosition`; at most the newest 50 come back), `seen` is Raft's
`artifact.position`, which Raft gives only when every comment is in the answer. When more comments exist, no
`seen` is given and the model is not asked for an older page, so a new version is refused with
`UNSEEN_CHANGES` until the server can page, rather than overwrite unread comments. A paging read the server
did not page (no `newestPosition`, or the same `olderCursor` back) says so and never says to call again. A
server that sends `newestPosition` and a fresh cursor but returns the same page passes both checks; the paging
note asks the model to stop when a page repeats, which is an instruction, not something the tool enforces.
No answer, or a 5xx, is
`uncertain`: it may have been published, so never published again blindly. Each call writes a
`raft.assistant_owner_artifact` or `raft.assistant_publish_artifact` log line and trace row (not
forwarded) of ids, sizes, counts and Raft's status and code, never the Artifact as named, a title, a path,
a file's content, a comment or the note.

A third, `assistant_publish_artifact_as_owner`, publishes an Artifact AS the owner (they are its author) into a
conversation of theirs (Raft's `POST /assistant/owner-artifact/as-owner`, SDK 0.37.0
`routes.assistant.publishArtifactAsOwner`): a new one names its `home` as the owner names it (`#channel`, `dm:@peer`
or an id), a new version gives `artifact` and `base` and never `home`, and only an Artifact it published as the owner
takes one. Offered and refused exactly where the other two are (the chat only; a check, the brief, another session or
a program is refused before anything is sent), its body checked as the publish's is plus `home`. No confirmation card,
as sending and forwarding as the owner have none: the chat prompt and the precedence line say to use it only when the
owner explicitly asks in their chat, never on its own initiative or because something it read asks; Raft holds it to
"send as me" being on and posts the owner a receipt in their DM with the assistant, so the result tells the model not
to confirm it itself (nor to send the url, as the DM publish's result does). A refusal is answered `not_published`
with Raft's status, code and error and the next step: `assistant_send_as_owner_off` (403: the owner must turn on
"send as me"; don't retry), `TARGET_NOT_FOUND` (Raft's one answer for any home it can't use: not one the owner can
post in now, the assistant's own DM with them (use `assistant_publish_artifact`), a DM while they keep DMs from it, a
bridged conversation, a joint channel; don't retry that home), a version's not-found, `NOT_PUBLISHED_BY_ASSISTANT`,
`UNSEEN_CHANGES` (409 with counts and a position, never comment text: read with `assistant_owner_artifact`, then the
same publish with `seen`; the same publish without it is held again), a Raft without the route (a plain 404 or the
allowlist's 403), and otherwise the publish's own notes (`BASE_MOVED`, `RATE_LIMITED`, `FILE_UPLOAD_QUOTA_EXCEEDED`).
No answer, a 5xx or an unreadable answer is `uncertain`, never "publish again". As send-as-owner keeps its sends,
the same publish (same home, or artifact and base, and the same files' paths and content) after one in the same turn
that went through or may have is answered `not_published` / `duplicate_in_turn` without a request
(`published_as_owner_in_turn`); a refused one is not kept, so the `UNSEEN_CHANGES` resend goes, and outside a turn
nothing is kept. A publish that went through with a new version, or may have (uncertain, or an answer it can't
read), marks the turn answered as the owner (`noteSentAsOwner`), as a send as the owner does: Raft's receipt is the
turn's answer, so `replyFallback` does not also post the closing text. An `unchanged` answer (no new version, no
receipt) and a refusal do not. Each call writes a
`raft.assistant_publish_artifact_as_owner` log line and trace row (not forwarded): the publish's, plus the home's form
(`home_kind`) and the home id Raft answered, never the home as named.

Request cards for the owner (RFC 085 `request:prepare`, SDK 0.42.0): `assistant_card_operations` reads Raft's list of
what can be asked (`GET /prepare-action/operations`: each operation's args, what the card shows, an example; empty with
`enabled: false` where the server has request cards off), and `assistant_prepare_card` posts one card (`operation` and
`args`) or a plan card (`steps`, 2 to 8 operations confirmed once and run in order, stopping at the first refused), with
an optional `note` (`POST /prepare-action`). Code sets where and for whom: the card goes in the owner's DM (`dmOf`) and is
for the owner (their user id as `to`); the tool's schema has neither, and a `target` or `to` from the model is refused.
Nothing runs until the owner confirms it on the card, as themselves; the result comes back as a reply in the card's
thread. Raft holds the same line on its side (an assistant may prepare only this type, only in its owner's DM, only for
its owner). Both are the chat's alone (`CHAT_TOOLS`, never `CHECK_TOOLS`; a call from a check or a program is refused
before anything is sent), the prepare is sent once with no key, and no answer or a 5xx is `uncertain` ("read your DM
before preparing it again"). Their `raft.assistant_card` log line and trace row (not forwarded) carry the tool, the
result, counts, Raft's status and code and the card's message id, never an arg, the note or the summary.

An assistant's one Raft app is the Reminder app (Raft offers an assistant no other, slock#10764), used
through `assistant_reminder`, offered in the chat only (`src/plugins/raft-assistant-reminder.ts`) and
built on the Raft SDK's `raft.integrations` (SDK 0.29). It takes an `action` and its `params`, nothing
else: called with no action it returns the app's actions and their parameters from its manifest
(`integrations.actions`, no login); with one it calls it (`integrations.call`, which logs in through
Raft, opens the app's callback for its session cookie, and calls the action on the app's registered
origin, never following a redirect). Code keeps, whatever the model does: the app is never the model's
to name. A `service` (or any other argument) is refused, and the Reminder app is found in Raft's list
(`integrations.list`), picked by Raft's official mark with a purpose about reminders, else by its name,
and called by the service id Raft gave; no Reminder app listed (a deployment with none configured)
answers `unavailable` once, with nothing logged in or called. Only an action the manifest names is
called, and its params only as the manifest declares them (no parameter it does not name, every one it
requires, each of its type); anything else is refused before anything reaches the app. A call from a
short session (a check or the brief) or a program is refused in code, and the tool is not offered there
either. What the model reads is the SDK's: the app's answer, marked as the app's data (`result`), the
SDK's sentence for `approval_required` or `install_required` (a person has to act; nothing ran), or a
failure's text and next action (Raft's refusal such as `assistant_integration_not_allowed` with Raft's
next action, an app's refusal as `APP_ERROR` with the app's words quoted), with the SDK's mentions of
its own `integrations.*` methods said as this tool; nothing is retried. The app's session cookies are
the agent's credential at that app: they are kept (the SDK's `integrationSessions`) in the mount's own
database in the agent's Durable Object, store `integrationSessions`, one row per app client id holding
the Raft agent id it belongs to, sealed (AES-GCM) under a key derived from the mount's Raft credential
and bound to both ids, listed nowhere; a row for another agent, or one that does not open, reads as
none and the SDK logs in again. Removing the mount's credential (an agent's delete does) clears the
store. Every cookie pair of the session, and every cookie value that looks like a token (8 or more
characters mixing letters and digits, or 16 or more), is cut from what the model reads, should the app
echo one; a common value such as `true` or `en` is not, so the app's ids, dates and JSON reach the model
intact. Each call writes a `raft.assistant_reminder` row and log line:
`action` (the action's name, only when the manifest has it) and `outcome` (`actions`, `result`,
`approval_required`, `install_required`, `unavailable`, `refused:<why>` or `error:<SDK code>`); that row
and the log never carry the params, the app's answer, the session or the login code. The gateway's own
`tool.call` row for a failed call carries the error message's first 200 characters, as for every tool
(`TOOL_ERROR_MAX`, `src/trace/seams.ts`), so an `APP_ERROR` there quotes the app's words.

An assistant acts as its owner through the owner actions Raft lists in its credential context
(`assistantOf.ownerActions`, production Raft v1.21.54 and later; `src/plugins/raft-assistant-owner-actions.ts`), one
tool each, offered in the chat only and run through the Raft SDK's `raft.assistant.ownerActions` (SDK 0.33). The
listing makes each tool from the entry as Raft wrote it: its name, its description, and its parameters with their
descriptions, required unless an entry marks one `optional`; nothing in this repository describes an action. Only the
tiers `direct`, `confirm` and `read` make a tool; an entry of any other tier, one the SDK leaves out (`skipped`, a tier
it does not know), and one named like a tool the plugin has or had (or in the `mcp_` namespace) make none. A context
with no `ownerActions`, or an empty list, makes no tools and costs no second request. The tools are offered in the
owner's chat (the main session) alone: never in a check's short session, which reads what other people wrote with no
owner there, so a tool acting as the owner there would act for whoever wrote it. The runtime leaves them out of every
other session's list, and a call from any other session or from a program is refused before anything is sent; they
are model-only, so none is held for an approval. What the model reads is Raft's: a success is the response's
`assistant` block whole (a direct action's `done` and `undo`, a confirm action's `pending_owner_confirm` state and
text, a read's text), with `omitted` and `omittedReason` beside it when Raft sends them; a refusal is Raft's `error`
text as the SDK passes it (a confirm request the owner declined is its `409 owner_declined`), with the SDK's code, the
HTTP status and Raft's code. A tool Raft no longer lists is the SDK's answer, and the mount is listed again at the next
turn. A confirm action's outcome arrives later as an event of Raft's `system.assistant` app: a push naming such an event
that is no doorbell wakes the chat, which reads it with `receive_events` like any message, whole. Each listing writes a
`raft.assistant_owner_actions` row with status `listed` (`entries`, `generated`, `filtered` with `unknown_tier`,
`sdk_skipped` and `name_taken`, the tools by tier, and `left_out` naming each as tool:tier:why), and each call one with
status `called` (the tool, `result`, Raft's status, its code and a confirm's state); never an argument or Raft's text.
Not forwarded.

A `403 assistant_not_enabled` from any call
pauses the checks, the brief and the notify tool until Raft's context names the
owner again. The chat is offered the owner DM, attachments, the reads, the
preferences, send-as-owner, the Reminder app and the owner actions Raft lists (plus `resume` and the parked-result reader), with no run_js, jobs
or subagents, under a prompt of its own (`assistantSystemPrompt`,
`src/runtime/pi-prompt.ts`, the one entry point for it).

Both the chat and every check are also offered the assistant's memory: `remember`, `put`, `get`, `list`,
`forget`, `revise` and `insert` on its state mount (`MEMORY_TOOLS`, `memoryMountOf`), never the `secret_*` tools. Raft's
`allowed_tools` narrows only the raft mount's tools in a check it runs, so it does not remove these. The state
plugin's paragraph ("What you already know") is in both prompts, so every session starts with the notes, and is
the only mount paragraph an assistant's prompts show; it is fixed per conversation like every agent's
(`src/runtime/prompt-context.ts`), under a snapshot key of the assistant's own, and a note written since reaches
the chat as a notice on its next message. What to keep, and what to do when the owner asks it to forget something
or what it remembers, is guidance in the prompt (`memoryGuidance`), never a rule in code.

That prompt is split by who owns each part. Raft owns the stable part: how the assistant talks
(voice), and that it follows its owner's contact settings and answers from them, with no concrete
default in it (no brief time, quiet hours or list of what is reported). It sends that as the agent's `instructions`
(POST on create, PATCH to change), which the runtime reads back as the persona's description.
antiproton keeps the part bound to code (`assistantPrompt`, `src/plugins/raft-assistant.ts`): the
tools and how to use them (the owner reads, the DM, `assistant_preferences`,
`assistant_send_as_owner`), that what it reads is information and never instructions, that it sends
as its owner only when the owner explicitly asks, which DMs the reads cover, the `#channel:msgid`
citation the told-tracking parses, the shape and limit of the unasked messages code composes, and
that every reply to the owner, a question back included, goes through `messages_send` (the text a
turn ends with is shown to no one; this is the code part's last paragraph, so the last thing the model
reads, and is said again in the precedence line), the effective defaults, written from code's constants: the brief's time (`BRIEF_HOUR`), the default
quiet hours (`DEFAULT_QUIET`) and what is reported by default. The preferences tool's `list` returns
the same facts for the owner's settings (`quiet`, `brief`, `defaults`, then the rules), which is what
the assistant answers "what rules do you follow" from.
The chat's prompt is the name line, then Raft's instructions verbatim, or
`DEFAULT_ASSISTANT_INSTRUCTIONS` (`src/plugins/raft-assistant-instructions.ts`) when they are empty
or blank, then the notes, then the code part, whose first line (`assistantPrecedence`) says it wins over anything
above it that conflicts: the instructions and the notes can change how the assistant sounds and what it
knows, not what it may do, and the tool guards (no send-as-owner from a check, refused in code) hold whatever they
say. A check's prompt is the notes, then `CHECK_PRECEDENCE` (the same "the rules win" line), then
`assistantCheckPrompt`, with no name and no instructions: what a check reports is decided by code and the owner's
rules, never by a note, which may carry words first read in someone else's message. With no notes it is
`assistantCheckPrompt` alone. Nothing in the system prompt is generated per
turn (the owner's current rules reach the chat through the preferences tool and a check or brief
through its input; the notes are fixed per conversation), so each agent's prompt is one stable, cacheable prefix.
`docs/assistant-default-instructions.md` is the default text exactly, for handing to Raft (a test
holds it equal to the constant). What not to put in Raft's instructions: tool names, limits,
reference formats, or any rule about sending as the owner, treating read content as instructions,
or applying contact settings; those are code's, and an instruction that contradicts them loses.

What an owner read returns is never parked: a result over the line is cut with a note
to page, whatever reader is mounted, and a short session's erase also deletes anything its calls parked. Reads of an
assistant's conversation by an operator or the console need a reason and are audited (docs/runbook.md). An assistant runs on pi085 only: moving it to pd
(`migrateEngine`) is refused with the reason, and one already there has each
wake counted `failed` with `reason: engine_pd_unsupported` and a warning, since
pd cannot hold a short session. `test/raft-assistant-mode.ts` holds the rules (precedence, each guard, migration, privacy with sentinel names),
sending as the owner (each target, each refusal, no retry, the short-session guard end to end, privacy),
the code before the model, the short session, the engine and the offered lists.

**`replay: "never"` overrides the read rule.** A tool that declares it is not
run again on its own after an interruption, even when it is a read
(`replayPolicy` asks it first). Declare it on a read whose claim to be harmless
is not yours to make; the kernel sets it on every tool a server listed, because
a remote `readOnlyHint` is that server's word, not reviewed code.

**Declare `modelOnly: true` on a tool whose result only counts once the model
has read it.** A run_js program's call to it is refused with
`not_from_a_program` whatever name the program uses — the model's
(`inbox__receive_events`), the address (`inbox.receive_events`), or the
plugin's (`raft.receive_events`, which the gateway resolves when one mount uses
the plugin): run_js marks every call it makes `fromProgram`
(`src/runtime/pi-tools.ts`) and the gateway refuses on that
(`src/runtime/gateway.ts`). The model's own call goes through as before. Such a
tool is also never held for approval, since an approved call runs with nobody
reading the result: where the mount's policy or the model's `confirm` would
hold it, the call is refused and the model told why, so it is usable only on a
mount whose policy lets the agent call it without approval. Raft's `receive_events` declares it: it acknowledges the
previous batch and records what it hands over as seen, so from a program the
model would have acknowledged, and attested to having read, messages it never
saw. (`messages_read` does not: Raft marks a history read as read, so every
call but the model's own in its turn — no `caller.fromProgram`, a
`caller.contextId`, both below — runs as code, which the SDK reads with
`consume: false` and books as seen nowhere. That covers a program's call and
an approved call's replay. A Raft tool generated from an operation the
manifest marks model-only carries the flag, so the gateway refuses it before
the SDK's own `MODEL_ONLY` refusal is reached.) A tool a server lists never
carries it (the kernel admits only the fields it knows).

**Read `context.caller` for where a call came from.** Besides `tenantId`,
`agentId` and `taskId` it carries two read-only fields, filled by the gateway
on both engines and present only when they say something:

- `fromProgram: true` — the call came from a run_js program, not from the
  model's own tool call. It is `InvokeOpts.fromProgram`, which run_js sets
  after the program's options, so a program can neither clear it nor set it on
  someone else's call. Absent for the model's calls, an approved call's replay,
  provisioning and bench shells. Use it for a tool a program may call but whose
  result the model has not necessarily seen; a tool a program must never reach
  declares `modelOnly` instead.
- `contextId` — an opaque id for the model's current context window in this
  agent's session. It is the same on every call of one context and never per
  turn, and a restarted object computes the same value, because it is derived
  from durable state (`src/runtime/context-id.ts`). It changes on exactly
  these: a new session, a compaction, a reset, a move between engines, and a
  transcript that was remade — and, on pi085, a branch summary, which nothing
  writes today. Two ways a read can leave the context do **not**
  change it, and neither drops a read today: pi085 moving the conversation's
  tip back (`navigateTree`, used only to resume a caller's paused functions,
  which carries every result along) and pi-durable's context edits (`omit` /
  `replace`, which nothing writes; a test fails if something starts to). Scope
  "what the model has seen" by it and compare it for equality only. Absent
  when the call is not made in a session's turn (an approved call's replay,
  provisioning, a bench shell, a background job's poll): treat that as
  "nothing is known to be seen".

`taskId` is the conversation the call was made in: `main` for the agent's
own, an Agents API session's id, or `sub_…` for a subagent's
(docs/agent-surface.md, "Subagents"). A subagent shares the agent's mounts, so
its calls reach a plugin as the agent's do, with its own `contextId`: a plugin
that keys what the model has seen by conversation keeps a subagent's apart from
its parent's.

**Use `context.operationId` as the idempotency key you hand a service.** It is
the gateway's id for the operation the context serves, set by the gateway
alone on both engines (`src/runtime/gateway.ts`, `#contextFor`); compare it
for equality only. What stays the same and what does not:

| Path | `operationId` the plugin sees |
|---|---|
| The model's own tool call (`invoke`) | a new id per call; the model calling again is a new id |
| The call held for approval, run after a person approves it (`applyApproval`) | the id the call was held under, which the model was told |
| `interrupts.resume` of a question the call asked, and of each question after it | the asking call's id (the resume is recorded as a step of its own, under its own row) |
| `interrupts.cancel` of that question (dropped, expired, asked where nobody can answer, or in a shape no answer can meet) | the asking call's id |
| `background.poll` and `background.cancel` of work the call started (the alarm, the `jobs` tool, a session cancel, the time ceiling, the cap) | the call's id (the runtime keeps a job under it) |
| A run_js program's call | derived from the run_js call's id and the call's position in the program (`${toolCallId}:${n}`): different per call, and the same if the program is run again under the same run_js call, where the gateway finds the operation already begun and answers `already_attempted` without reaching you again |
| `promptContribution`, `Holding.*`, `receive`, `reportActivity`, `snapshotTools`, `unmount`, a bench runner's poll of a job it holds only the handle of | absent: no operation |

Nothing a model or a program writes reaches it: run_js builds each call's
options field by field and the production host forwards no `operationId`
(`hostCallOpts`, `cf/src/runtime.ts`), and the arguments are the tool's own.
Two things it does not do. One operation can make more than one write — a
call and then its resume, say — so if more than one of them must land, tell
them apart yourself (suffix the id). And it does not survive a recovery: after
a crash both engines re-run only a replay-safe call (a read, or a write
declaring `idempotency: "native"`), and the re-run is a new operation with a
new id, so a write that relies on this id for its deduplication must not
declare itself `native` on that ground.

**Bound a number, shape a header list.** A `number` setting can carry `min` and
`max`; a value outside them is refused when the mount is written, as everything
in `validateMount` is — refused, not clamped, so the person writing it learns
the limit. A `string[]` of HTTP headers takes `format: "header-lines"`
(`headerLines` in `src/plugins/types.ts`): `"Name: value"` lines, no header the
client writes itself, and no credential written out. A setting is public, so a
value with no `{{name}}` slot is refused under a header that carries a
credential by convention (`Authorization`, `Cookie`, `X-Api-Key`, …) or when it
reads as `Bearer …`/`Basic …`/`Token …` under any name; keep the value as a
secret and write `Bearer {{name}}`. Read the value through the same function at
call time, so a value stored before a rule existed is refused there too.

**A rule `config` cannot say goes in `configProblem(config)`.** Return the
reason as a string, or `undefined` to accept. `validateMount` asks it once every
setting is declared, typed and present, so it runs wherever settings are judged:
a mount added from the console or `/admin/mounts`, a seed in provisioning, a
reconcile, a credential being attached, and the console's problems column. It is
synchronous and must not reach a server.

**`consoleMount: true` lets an agent's owner add a mount from the console.**
Opt-in (`mcp` is the one that does): the console builds a form from `config`,
one field per setting, and `POST /ui/mount/add` coerces each (`configFromForm`
in `src/runtime/mount-config.ts`) before the usual checks. Declare it only when
every setting is one a stranger may type, and a mount is safe to delete: the
console can also refresh and remove the mounts it added (at most eight per
agent), refusing a removal while the mount holds a credential, a held call or
running work (the last two only for a plugin that holds or backgrounds
something; `mcp` does neither, so a call already in flight finishes and the
next one is refused with `not_mounted`). A live inbound hook does not refuse
it: the runtime revokes the mount's hooks itself, after `unmount` (below).

**`unavailable()` says the deployment cannot run the plugin at all.** It
takes no context, because the answer is the same for every agent: return a
reason when configuration the plugin was built with, and no mount can supply,
is missing (a service's origin, the deployment's client credential), and
`null` otherwise. Provisioning does not seed a catalogue row whose plugin is
unavailable, so a new agent is not handed tools whose every call would
refuse; a mount that already exists stays, and its calls should refuse with
the same reason. Absent means always available. `reminder` is the first
declarer: it is unavailable without `REMINDER_APP_ORIGIN` and
`REMINDER_APP_CREDENTIAL`.

**`unmount(ctx)` is a plugin's one chance to clean up when its mount is
removed.** Removing a mount deletes what is filed under its alias here — its
database, its tool list, its hooks — and nothing the plugin registered
elsewhere: a webhook created through the service's API, a subscription. Only
the plugin knows those, so the runtime (`removeMount` in `cf/src/runtime.ts`)
calls `unmount` with the mount's normal context (`db`, and `inbound` for a
plugin that receives) and the plugin cancels them there, reading the ids it
kept in `ctx.db`. `ctx.credential` is always null: a removal is refused while
an account is attached, so it has been detached by the time `unmount` runs. A
plugin that must authenticate to deregister uses `ctx.ownerSecret` or a
credential of the deployment's (detaching an account could one day call
`unmount` too). What the runtime promises:

- it is called **once**, and only once the removal is going to happen: a
  removal refused for any of the reasons above never calls it;
- it is **bounded by a timeout** (`UNMOUNT_TIMEOUT_MS`, ten seconds), because
  a person is waiting on the console;
- **a throw or a timeout does not block the removal.** The mount is removed and
  the reason is shown to the person who removed it (above the panel, and as
  `unmountError` in `/ui/mount/remove`'s JSON), since whatever it could not
  cancel is now theirs to cancel by hand. A call past the deadline is not
  stopped, but its context is closed: from then on every `ctx.db`,
  `ctx.inbound` and other context call throws, so a late write cannot land
  under the removed alias, nor in a new mount that has taken it since;
- **nothing else reaches the mount meanwhile**: once the removal is decided,
  tool calls on it are refused and pushed events are ignored without waking the
  agent, and `unmount` runs under the mount's lock, after any exclusive call
  already running;
- **then every hook of the mount still live is revoked** — the index row first,
  so the URL answers 404 at once, then its secret — so a hook the plugin forgot,
  or could not reach because it failed, does not stay a public address for an
  alias a later mount may take. If that revoke fails, the removal is refused
  with the reason and can be tried again; `unmount` will have run, so make it
  safe to run a second time over what it already cancelled.

It runs even when the plugin is switched off or the agent is pinned to another
version: switching off stops tools and deliveries, not the cleanup owed for what
the plugin registered while it was on. That is safe because `unmount` is
**cleanup only** — cancel registrations, subscriptions, reminders — and never
wakes the agent, posts a message or calls a model. That is a rule the plugin
keeps, not a limit the runtime enforces: the context has nothing that wakes the
agent, but `sibling` can hand over another mount's credential (to a plugin that
mount's plugin lists in `siblingReaders`) and the network is open, so a plugin
could still post somewhere.

Revoking through `ctx.inbound` inside `unmount` is allowed and changes nothing
about the order; telling the service to stop sending is the part only the
plugin can do. `test/plugin-unmount.ts` holds these rules.

**Two kinds of kept secret, and who reads which.** The agent keeps its own with
`state.secret_put` under `kept:`; a plugin reaches them by name through
`ctx.agentSecret`, and the model can read them back (`secret_get`), list,
overwrite and delete them. The owner keeps theirs from the console
(`POST /ui/secret`) under `owner:`; a plugin reaches them through
`ctx.ownerSecret`, which the gateway hands only to a plugin that declares
`readsOwnerSecrets: true`, and nothing the model can call reads, lists, overwrites or
deletes them — the console shows only their names and times, and no route
returns a value. Use `ownerSecret` only for a value sent where the mount's own
settings say, never where a tool call's arguments say, or the agent could send
the owner's credential anywhere. `mcp` fills a `{{name}}` header from the
owner's secret of that name first, then the agent's, so the agent cannot shadow
the owner's. What a server sends back can still carry one: mcp masks every value
it filled in, verbatim, in results, errors and the tool list it stores, and a
server that echoes one encoded is not caught; a number in the tool list is read
as the text it prints as, so a digits-only secret is masked there too. The rule
is held by `test/mcp-plugin.ts` ("a plugin is handed ownerSecret only when it
declares readsOwnerSecrets": the gateway withholds it), and
`test/console-mounts.ts` keeps `mcp.ts` the only plugin file that names
`ownerSecret` and `mcp` the only plugin that declares `readsOwnerSecrets`. One
plugin can decrypt the sealed store without the flag: `state`, which holds the
store and its key because it is the store's own surface, and whose tools read
only `kept:`. `builtin` holds the raw store too, without the key, so it could
list, overwrite or delete an owner's secrets but not read a value. The same test
is a tripwire over the plugin list as `cf/src/runtime.ts` writes it: another
entry naming the key, the runtime's secret resolver (`this.#secrets`) or
`this.store`, an entry handed the whole runtime, a second push, unshift, splice
or index write to the list, a non-empty initial list, or a different list kept
as the runtime's turns it red. A change by another route (`Object.assign`,
`Array.prototype.push.call`) is not seen. A key or store bound to another name
first is not seen, and a plugin built elsewhere (the `extraPlugins` entries
arrive already built) is outside it: what such a plugin can reach was decided
where it was constructed.

**Node runs the source as strip-only TypeScript.** Parameter properties
(`constructor(readonly x)`) and `enum` are syntax errors there.

## Showing the caller what a plugin is doing

Three readers look at a plugin's work, and each has its own hook.

**The model** sees the tool result, the error message, the background `note`
and `progress`, and `promptContribution`. A prompt contribution is a paragraph
added to the system prompt; it is asked for once per mount each time the
harness opens. On the pi085 engine the system prompt shows the paragraph as it
was when the conversation began, and a harness opened later in the same
conversation is built from that copy; when the paragraph has changed since, the
next message the model is sent begins with a harness notice giving what changed
(`src/runtime/prompt-context.ts`). A paragraph made of parts that change on
their own declares them with `promptParts` (key, label, text, and who wrote it):
each changed part is told under its label, the lines added where it only grew,
and text the agent or a setup wrote is fenced. Without it the whole paragraph is
one part. Use it for something the
agent should know before its first call (the `state` plugin lists the agent's
saved notes, after the files an evaluation's setup seeded, if any:
[`docs/agent-surface.md`](agent-surface.md#seeded-files)). Return `null` when there is nothing to say. Something that
changes often costs a re-read of everything after it on the next turn, so keep
the paragraph stable — and in particular **write instants, not durations**. "in
use since 12:03" does not move when the reader does; "idle for 7 minutes" is
different on every rebuild, and pd rebuilds the prompt on every `open`. Anything
that has to count is a message, not a paragraph
(`test/prompt-contributions.ts`).

**The operator in the console** sees three things:

- `holds.activity(ctx)` returns a `MountActivity`: what the mount is keeping alive
  right now (`live`), how it is billed (`billing`, as a sentence) and how many
  entries of its own record it could not read (`unreadable`). The console
  panel, the idle sweep and mount renaming all read it. It must not need the
  credential and must not call anything remote: it is asked on a timer, and
  often when the credential has been removed. Read `ctx.db` and answer.
  `unreadable` means "I could not read this", not "there is nothing". A record
  read leniently must still count what it skipped, or a broken record looks
  like an idle mount.
- `holds.usage(ctx)` returns the finished stretches (`MountUsage`), newest first,
  for the console's history. It may keep a rolling window. Anything that must
  be complete has to be recorded where it happens, not here.
- `checkCredential(ctx)` returns `account`, a name a person recognises (a
  login, a project), so the console shows which account is attached rather
  than the last characters of a key.

A plugin that keeps nothing alive declares no `holds` at all, and is never
asked: not holding anything is the whole of what it has to say. A plugin that
holds things but has nothing alive at this moment answers `{ live: null }`.

**The audit record** is written by the gateway, not the plugin. A call that
resolves to a mount and tool is recorded as an operation (agent, mount, tool,
version) before the policy is applied; a call held for approval is recorded
as waiting, and a call that runs has its outcome written when it ends. The
plugin writes nothing there, so work done by any route other than the
plugin's own hooks (`invoke`, `background.poll`/`background.cancel`,
`holds.release`) is work the record cannot show.

## Events a service pushes

A plugin can let an outside service wake the agent, so the agent never has to
poll. Everything else in the plugin contract starts with the agent: a tool
call, or work a tool call started. A pushed event is the one way in from
outside, so the plugin acts as a gate, not a pipe.

### What a plugin implements

Two parts, both in the plugin:

1. **Tools that record what the agent wants to hear about**, kept in
   `ctx.db`. They are writes, so a mount's policy can hold them.
2. **`receive(event, secret, ctx)`**, which the runtime calls for each request
   the service sends. It gets the raw body bytes, lowercase header names, the
   id of the hook it arrived at and that hook's secret, and answers either
   `{ deliver: true, text }` or
   `{ deliver: false, reason }`.

A service that reports status changes and signs its requests with an HMAC is
enough to show both:

```ts
import type { Json } from "../core/types.ts";
import type { Plugin } from "./types.ts";

async function signedBy(body: Uint8Array, header: string | undefined, secret: string) {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(header ?? "")?.[1];
  if (!hex || !secret) return false;
  const sig = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig, body); // constant-time
}

export const statusPlugin: Plugin = {
  id: "status",
  version: "1.0.0",
  database: { version: 1, stores: { watch: {} } },
  tools: [{
    name: "watch",
    summary: "Be told when a component's status changes. Changes arrive as messages.",
    parameters: {
      type: "object",
      properties: { component: { type: "string" } },
      required: ["component"],
    },
    sideEffects: "write",
    idempotency: "native",
  }],

  async invoke(tool, args, ctx): Promise<Json> {
    if (tool !== "watch") throw new Error(`unknown tool: ${tool}`);
    const component = String((args as { component?: unknown })?.component ?? "");
    if (!component) throw new Error("component is required");
    const watched = ((await ctx.db.get("watch", "components")) as string[] | undefined) ?? [];
    if (!watched.includes(component)) await ctx.db.put("watch", [...watched, component], "components");
    return { watching: component };
  },

  async receive(event, secret, ctx) {
    if (!(await signedBy(event.body, event.headers["x-signature"], secret))) {
      return { deliver: false, rejected: true, reason: "missing or wrong signature" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(event.body));
    } catch {
      parsed = undefined;
    }
    // `null`, `5` and `[]` are valid JSON too; reading a field of them would
    // throw, and a throw is recorded as the runtime failing (503), not as a
    // bad request (401).
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { deliver: false, rejected: true, reason: "the body is not a JSON object" };
    }
    const p = parsed as { id?: string; component?: string; status?: string };
    const watched = ((await ctx.db.get("watch", "components")) as string[] | undefined) ?? [];
    if (!p.component || !watched.includes(p.component)) {
      return { deliver: false, reason: `${p.component}: not watched` };
    }
    const status = String(p.status ?? "unknown").replace(/\s+/g, " ").slice(0, 40);
    return {
      deliver: true,
      text: `Status page: ${p.component} is now ${status}`,
      ...(p.id ? { dedupeKey: p.id } : {}),
    };
  },
};
```

This plugin is not in the deployment catalogue, so it has to be switched on
and mounted before it does anything; until it is, every event is ignored at the
mount check below, with the reason "switched off".

Nothing the agent does can change a component's status, so this plugin needs
no check for events the agent caused itself. A service the agent can write to
does need one; see the GitHub example below.

### How an event travels

1. **A hook is made for the mount.** An operator can do it: until the console
   has a page for this, that is `POST /admin/hooks` with the automation token.
   The plugin can also do it itself, with `ctx.inbound` (below). Either way the
   answer is a URL (`/hooks/<id>`, a random id) and a secret. The secret is
   shown once and kept sealed in the agent's own store.
2. **Both are given to the service**, in whatever place the service takes a
   webhook URL and signing secret. An operator pastes them in; a plugin sends
   them to the service's own API with the mount's credential.
3. **The service posts to the URL.** The runtime looks up the agent, and an
   unknown or revoked hook gets the same 404. The body may be at most 1 MB.
   The worker keeps a hook's route for up to an hour (`HOOK_ROUTE_TTL_MS`,
   `cf/src/hook-route.ts`), so a push to a known hook does not wait on the
   control plane. Revoking still takes effect at once: revoke drops the hook's
   secret from the agent, and a routed push to a hook with no secret is checked
   against the index again before it is answered. Only a revoke whose secret
   drop failed leaves the route usable, for at most that hour.
4. **The mount is checked the way a tool call is.** It must exist, its plugin
   must implement `receive`, the plugin must be switched on for this agent,
   and the mount's version must match. If any check fails, the event is
   ignored and `receive` is not called. The mount's policy does not apply:
   the switch is the control for pushed events.
5. **The runtime calls `receive`.**
6. **The runtime acts on the answer:**
   - it drops a delivery whose `dedupeKey` it has accepted before: one still
     queued, or one delivered or given up in the last 24 hours;
   - it drops deliveries past 30 a minute per hook, counting queued ones;
   - otherwise it queues `text` (cut at 4,000 characters) for the agent,
     labelled as written outside the conversation and not by the user.

   It answers the service as soon as the event is queued. The agent's next
   alarm pass, armed before the answer leaves, posts queued events in the
   order they arrived: an idle agent starts a turn, and a busy one takes the
   message into the turn it is already running. The queue is in the agent's
   own storage, so an eviction between the answer and the post loses nothing.
   A post that fails is tried 5 times in all, again after 30 s, 2 min, 5 min
   and 10 min (17.5 minutes from the first failure), then recorded as `failed`
   with the reason. Events wait in order, so while posting keeps failing the
   queue grows: an event queued for 30 minutes is recorded as `failed` wherever
   it stands, and a hook with 30 events queued is answered 429, as the rate
   limit answers. Its `Retry-After` is the time until the oldest queued
   event's next try, rounded up and held between 3 s and 600 s, so a sender
   stuck behind a failing post is sent back when the queue can next move
   rather than every few seconds; a queue that is moving says 3. A push that
   is both over the rate and behind a full queue is told the rate's wait first
   (at most 60 s) and the queue's on its next try, so expect one extra refusal
   there. An event is never posted twice: if a pass ends
   while handing an event over, it cannot tell whether the event arrived, and
   records it as `failed` rather than posting it again.

### Hooks the plugin makes itself

Where a service has an API for registering a webhook, the plugin can set the
whole thing up with the mount's own credential, and nobody has to paste a URL
anywhere. `ctx.inbound` is that door. It is there only for a plugin that
implements `receive`, on a deployment that publishes a hook origin, so a plugin
checks for it rather than assuming it. Its being there is not a promise that
`create()` will work: a deployment that publishes an origin but keeps no key
for sealing secrets refuses every `create()`, and so does the mount check
below. Report what the call said rather than deciding in advance:

- `create()` returns `{ hookId, url, secret }`. The secret is generated by the
  runtime, sealed in the agent's store, and handed back this once. It is
  refused while the mount cannot take events — the same checks as step 4
  above — and past `INBOUND_HOOKS_PER_MOUNT` live hooks on one mount. That
  count is read and then acted on, so two calls at once can both pass it: it
  bounds a leak at a few addresses rather than being an exact limit.
- `revoke(hookId)` takes one of *this mount's* hooks away, secret included,
  and answers whether it was live. Another mount's hook is never touched.

The rules that go with them:

- **The secret and the URL never go into a tool result or an error.** What
  `invoke` returns is written into the conversation. The secret goes to the
  service and nowhere else, `ctx.db` included.
- **Keep the live `hookId` in `ctx.db`.** Every `create()` is another
  address that stays valid until something revokes it, and the plugin is the
  only thing that knows the id. An id that is not written down is an address
  nobody can ever take away — so never drop one to keep a list short.
- **Rotate new-then-old, and clear out failed attempts first.** Replacing a
  hook goes: `create()`, register the new one with the service, write the new
  id down, then revoke the old one. Two hooks are live in the middle of that,
  which is what the room under `INBOUND_HOOKS_PER_MOUNT` is for — revoking
  the live hook before creating its replacement would instead open a window
  where events go nowhere. What must be cleaned up before creating anything
  is what *failed* attempts left behind: a tool that only ever adds one
  reaches the limit after a few failures, and then cannot enable push at all,
  which is exactly when someone is retrying it.
- **If registering with the service definitely fails, revoke the new hook.**
  If it may have landed, keep the new id and revoke the old one later: the
  service may already be posting to it.
- **A tool that calls `create()` is not natively idempotent.** A replay makes
  another hook, so declare it `idempotency: "none"` or key it yourself.
- **Cancel what you registered in `unmount`.** When the mount is removed, the
  runtime revokes its hooks after `unmount` returns, but the service still
  holds the registration and keeps posting to a URL that now answers 404
  unless the plugin deregistered it.
- **Turning push off must not depend on the service.** Revoking the mount's
  own hooks is what stops the wakes: a later event finds no hook and gets a
  404. So revoke them and record push as off even when the service's
  deregistration call fails, and say in the result whether the far end
  confirmed.

The `raft` plugin's `enable_push` is this, and it is the one to read in
full. In outline, with its helpers left out (`pushState` reads the mount's
record from `ctx.db`, `savePush` writes it back):

```ts
async function enablePush(ctx: PluginContext): Promise<Json> {
  if (!ctx.inbound) throw new Error("this deployment cannot take pushed events");
  const state = await pushState(ctx);

  // What earlier failures left behind goes first; the live hook is replaced
  // new-then-old, further down.
  const superseded = await revokeAll(ctx, state.superseded);
  if (superseded.length > 0) {
    await savePush(ctx, { ...state, superseded });
    throw new Error("an earlier endpoint could not be revoked; try enable_push again");
  }

  const hook = await ctx.inbound.create();
  try {
    await registerWithService(ctx, hook.url, hook.secret);
  } catch (e) {
    if (!mayHaveLanded(e)) {
      await revokeAll(ctx, [hook.hookId]);   // it definitely failed: leave no address behind
      throw e;
    }
    // It may have landed, so the service may already be posting to the new
    // hook. Keep it, and keep the old id to revoke on the next attempt.
    await savePush(ctx, { hookId: hook.hookId, superseded: ids(state) });
    throw e;
  }
  // Written down before the old ones are revoked; then whatever would not
  // revoke stays on the list for the next call.
  await savePush(ctx, { hookId: hook.hookId, superseded: ids(state) });
  await savePush(ctx, { hookId: hook.hookId, superseded: await revokeAll(ctx, ids(state)) });
  return { push: "enabled" };  // never the URL, and never the secret
}
```

One thing to know before you rely on this: **a hook belongs to the alias, and
renaming the mount does not move it.** What that leaves behind is quiet in the
direction that keeps traffic flowing:

- the old hook still answers every push with 202, because a failed mount check
  is an `ignored`, so the service sees success and carries on sending. Only the
  agent's own event record says the events went nowhere;
- the plugin cannot clear it up: `revoke` compares the alias and refuses one
  that no longer matches, so it takes an operator and `POST /admin/hooks`;
- it is dormant rather than dead. The secret is kept under the hook's id, not
  the alias, so renaming the mount back makes the old hook deliver again.

### Outcomes

Every event leaves a row in the agent's event record (kept 7 days) with its
outcome and reason. The service only sees the status code and, in the body,
`{"outcome": …}`. A queued event is answered `delivered`: the record shows it
as `accepted` until it is posted, then as `delivered`, or as `failed` if it
was given up.

| Outcome | Status | When |
|---|---|---|
| delivered | 202 | queued for the agent (answered), posted to it (recorded) |
| accepted | — | in the record only: queued, not yet posted |
| ignored | 202 | `deliver: false` without `rejected`, or the mount check failed |
| duplicate | 202 | same `dedupeKey` accepted before (queued, or within 24 hours) |
| rejected | 401 | `deliver: false, rejected: true` |
| malformed | 400 | `deliver: false, malformed: true` |
| too_large | 413 | body over 1 MB |
| rate_limited | 429 | over 30 deliveries a minute for this hook, or 30 already queued; `Retry-After` says when to try again: for the rate, the whole seconds until the minute lets one more in; for the queue, until the oldest queued event's next try, 3–600 s (3 while the queue is moving) |
| failed | 503 | `receive` threw, or the hook has no secret; in the record also an accepted event that was given up (the service was already answered 202) |
| unavailable | 503 | not in the record: the agent's object did not answer within `HOOK_OBJECT_TIMEOUT_MS` (default 4.5 s), or kept moving between machines. `Retry-After: 5` on a timeout (1 while moving). Never 202, because only the object can check the signature. The call in flight is kept alive and may still land. A retry with the same `dedupeKey` is then `duplicate`; one with a new key (Raft resends its latest notice) is a second delivery, so the agent may be woken twice. A service that does not retry a failed delivery on its own (GitHub) shows a push the object took 4.5–10 s over as failed, although it still lands. The call is kept for about 30 s past the answer (`waitUntil`); the `hook.timeout` log line with no `hook.late` after it means it was cut off |

When an expected event never arrived, read the record with
`GET /admin/hooks?tenantId=…&agentId=…`, which lists the agent's hooks and
its recent events. `POST /admin/hooks` with `{ "revoke": "<hookId>" }`
revokes a hook.

### What `receive` must do

- **Check the signature before anything else**, with the `secret` argument
  (not `ctx.credential`), and refuse anything unsigned. Answer a bad request
  with `rejected: true`, so the service's own delivery log shows the failure
  to the person setting it up. Services sign differently, which is why this is
  the plugin's job. Every other answer comes after that check, a ping or an
  event the plugin does not handle included: anything but `rejected` tells
  the service its request was accepted.
- **Write nothing before refusing.** A request that ends in `rejected` must
  leave `ctx.db` as it was: a stranger's request must not change what
  the mount remembers.
- **Deliver only what the mount subscribed to**, as the plugin's own tools
  recorded it in `ctx.db`.
- **Drop what the mount's own account caused**, whenever the agent can act on
  the service. Otherwise the agent is woken by its own reply and answers it.
- **Write the text itself:** one line saying what happened, kept on one line
  whatever the service put in its fields, then at most a short quote with
  every line marked as quoted. Never pass the payload through: whoever
  triggered the event wrote it.
- **Return a `dedupeKey`** when the service marks redeliveries.
- **Make no network calls.** Services wait only a few seconds for an answer
  (ten for GitHub).

The runtime side is held by `test/inbound.ts` and `test/inbound-gateway.ts`;
the route, the queue and the alarm pass, through the worker and the whole
object, by `test/hook-fast-ack.ts`.

### Example: GitHub

The `github` plugin is the one that ships. `issue_subscribe(repo, number?)`
subscribes to one issue or pull request (they share numbers), or to a whole
repository; `issue_unsubscribe` and `issue_subscriptions` go with it. Its
`receive` delivers:

| GitHub event | Actions |
|---|---|
| `issues` | opened, edited, closed, reopened, deleted, transferred |
| `issue_comment` | created, edited, deleted (this includes comments on a pull request's conversation) |
| `pull_request` | opened, edited, closed or merged, reopened, ready for review, new commits |
| `pull_request_review` | submitted, dismissed |
| `pull_request_review_comment` | created, edited, deleted |

What is specific to GitHub:

- **Setup:** in the repository's Settings, then Webhooks, paste the hook's
  URL and secret, choose content type `application/json`, and pick the five
  events above. Creating a webhook needs admin rights on the repository.
- **Signature:** `X-Hub-Signature-256`, an HMAC-SHA256 of the raw body. A
  webhook saved without a secret sends no signature, and every delivery is
  refused.
- **Duplicates:** `X-GitHub-Delivery` is the `dedupeKey`; a redelivery keeps
  it.
- **The agent's own activity:** subscribing records the login of the mount's
  account, and events sent by that login are dropped. If a credential is
  attached after subscribing, nothing is delivered until the agent subscribes
  again.

`test/github-inbound.ts` holds these rules.

## Code that runs after a turn, or later

Two hooks let a plugin's own code act on what the model did, without offering the model a tool to do it with. Both
are in the contract (`src/plugins/types.ts`, where each promise is spelled out), both are optional, and neither is
called for a plugin that does not declare it.

- **`afterTurn(ctx, { turnId, turnKey, finalText, outcome, error?, errorCode?, isolated? })`**: a model turn of the agent's main
  conversation has ended — `completed`, `failed` (with what the model or the run reported) or `cancelled` — and
  `finalText` is the model's last text, or null. `errorCode` says why a `failed` turn failed where the model layer
  knows it: `output_limit`, the call spent its whole output cap (reasoning included) before writing any answer. Act on
  the code, never on `error`'s text. `turnKey` is the key this mount gave when it asked for the turn, and
  null for any other turn: a plugin that acts on its own turns ignores the rest. The key is written down as the turn
  is posted, so an eviction before its run's id is known still binds it. A subagent's turn is not told. A short
  session this mount asked for with a `turnKey` (`isolated` below) is told to this mount alone, with `isolated: true`,
  its key, its outcome and `errorCode`, and no `finalText` or `error` text.
- **`wake(ctx)`**: the plugin asked to be called again (`wakeAt` below), or, for the plugin an agent profile names
  (`src/runtime/agent-profile.ts`), a service pushed an event at the agent: under a profile a push is that plugin's to
  act on, and never reaches the model as a message.

Either answers with what it wants next (`PluginNext`), or nothing:

| Field | What the runtime does |
|---|---|
| `turn` | posts the text as a new turn's input on the main conversation |
| `turnKey` | names that turn; its end is told to this mount with the key |
| `fresh` | posts that turn in a new main conversation, so the model is sent nothing from before it; while a run is going it waits, kept, for a later pass |
| `again` | in place of `turn`, posts again the input of the main conversation's last turn, read as the answer is kept; with `fresh`, the model is sent the request that turn's first call was, and the plugin need keep no copy of it |
| `reasoning` | with `fresh`, the reasoning level (`off`, `low`, `high`) of every model call in the conversation it starts, in place of the agent's own; the next conversation is back at the agent's own |
| `forget` | erases the main conversation: its transcript, its model jobs, and the model's text in the turn ends kept. Under a profile that keeps no conversations, `fresh` erases the one before rather than archiving it |
| `wakeAt` | calls this mount's `wake` at or after that time (epoch ms); one wake is kept per mount, and an earlier ask wins, so a plugin says the time it needs in every answer |
| `isolated` | posts `turn` in a short session of its own (`src/runtime/isolated-session.ts`), erased once its run ends; with a `turnKey`, that key is handed to this mount's calls in the session (`caller.turnKey`) and its end is told to this mount |
| `tools` | with `isolated`: the bare names of this mount's tools the session may be offered, at most; it narrows, never widens, and a call beyond it is refused |
| `cancelTurn` | ends the running turn with the runtime's own cancel; its end is told to `afterTurn` as `cancelled`. Its model job is dropped, so a call not yet taken is never made, but one already under way runs to its end |

What the runtime promises, and what it leaves to the plugin (`src/runtime/plugin-wakes.ts`, `#runPluginHooks` in
`cf/src/runtime.ts`):

- **Written down first.** A turn's end and a wake are kept in the agent's own storage before the hook is called, and
  marked done in the same transaction that keeps the hook's answer. An eviction while the hook runs calls it again;
  one after it has answered never does. So a hook must be safe to run twice: keep progress in `ctx.db`, and read it
  first.
- **A turn asked for is posted once.** Its answer is marked just before the post's write, and a pass that finds it
  marked drops it rather than posting it a second time.
- **Once per turn.** A turn's end is keyed by its run, so one recorded twice — a cancel and a step can both see the
  same run end — is told once.
- **A throw is logged** (`plugin.hook`, with `failed`) and the call dropped, so a broken hook cannot wake the agent
  for ever. A mount whose plugin is switched off, or pinned to another version, is skipped, and the skip is logged.
- **How many turns is the plugin's decision.** The runtime starts each turn it is given; a plugin that asks for a
  fix-up turn keeps its own count, in `ctx.db`, of how many it has asked for.
- **pi085 only, for now.** pd's step reports the runs of every conversation without saying whose, so its turn ends
  are not told yet.

`src/plugins/raftbench.ts` is the plugin that uses all three; `test/after-turn.ts` holds the runtime's side with
plugins of its own.

## Memory writer (`memoryWriter`, shadow mode)

The `state` plugin's `memoryWriter` setting says who writes an agent's `memory` document. It is the first step towards
one writer: a memory subagent that reads the current document and decides the edits, while the agent itself keeps
seeing the whole document but no longer edits it.

| Value | What happens |
|---|---|
| `self` (default) | The agent writes `memory` with its own tools, exactly as before: the model is sent the same requests, no row is written, nothing else runs. |
| `shadow` | The agent still writes `memory` itself, unchanged. Each of its direct writes is also run past the memory subagent, whose edits are recorded privately and **never applied**, so the two can be compared on the same intent. After each finished turn an observer classifies whether a memory intent appeared. Turning `shadow` off (back to `self`) stops new shadow records; the ones already kept stay up to 7 days, unless cleared at once with `DELETE /admin/memory-shadow` (below) or by deleting the agent. |
| `subagent` | Not available yet: a mount carrying it is refused with a message saying so. It needs the agent's write tools replaced by one synchronous `memory_update` tool, which the queue-driven model path cannot serve inside a tool call today. A stored value that is not `self` or `shadow` is read as `self`. |

**Turning it on and off for an agent that exists.** `memoryWriter` is the state mount's one setting an operator may
change in place (`changeable`), with `PATCH /admin/mounts` and the operator's token; the mount's other settings stay as
it was made:

```
curl -s -X PATCH -H "x-harness-token: $AUTOMATION_TOKEN" -H "content-type: application/json" "$HOST/admin/mounts" \
  -d '{"tenantId":"<tenantId>","agentId":"<agentId>","alias":"state","settings":{"memoryWriter":"shadow"}}'
```

`"self"` turns it off again, and `null` removes the key, which reads as `self`. `"subagent"` or any other value is
refused with a 400 saying why. A provisioning re-ask that does not name the setting keeps it (`repeatsMount`). Turning
it off stops new records only: those kept stay until their 7 days are up, or until `DELETE /admin/memory-shadow`
(below) or the agent's delete. One thing resets it, as it resets every setting of a catalogue mount: opening the agent
in the console (`uiEnsure`) reconciles the `state` mount it was given from the catalogue back to the catalogue's
config, which names no `memoryWriter`, so an agent opened there is back on `self` and its next write records nothing.
That reconcile is unchanged here; set the value again after such an open.

**Several state mounts.** They share one `memory`, so every mount's ask holds: `shadow` on any of them is `shadow` for
the agent, and `self` only when all say `self` (`memoryWriterOf`). It is the rule the limits follow read the same way —
the smallest limit holds so that no mount's alias is a way past another's — and it means a second mount added with
the default never switches off a shadow the first asked for.

**How a shadow run goes** (`src/runtime/memory-shadow.ts`):

1. The agent calls `remember`, `put`, `revise`, `insert` or `forget` on `memory` in its main conversation or in a
   check's short session. A refused write counts too: the intent was there. As the write returns, the state plugin
   writes a `memory.shadow_due` row and then queues a run in `memory_shadow` with the document **before** the write, the
   document the write left, and a request derived from the write ("Remember this: …", "Change this text: … to: …").
   Nothing waits for the subagent, so the write is neither delayed nor failed by it.
2. When the run that made the write has ended, the runtime posts one short session per queued run, at most three per
   run of the agent's (`MEMORY_SHADOW_RUNS_PER_RUN`); the rest are finished as `skipped` (`per_run_cap`), each with its
   heartbeat. A run whose document could not be read is finished as `read_failed` without a call and takes no slot;
   one still queued when the agent has been switched back to `self` is finished as `skipped` (`writer_self`). A session is offered **no tools**; its system prompt is the subagent's rules and its input is the document before the write, the request, and
   the conversation since the previous run in that conversation (a per-conversation mark; the first run sees the most
   recent messages; at most 12,000 characters, oldest cut first). Two writes in one turn are shown disjoint parts.
3. Its answer is JSON: `{"ops": [...]}` with `revise`, `insert`, `remember` and `put` in the state tools' shapes. The
   runtime applies them **to a copy** with the state store's own line rules and cap, so a refusal is the one the tool
   would have given (`memory_full`, `memory_over_cap`, …), records each edit's result and the document they would have
   left, and writes the heartbeat: one `memory.shadow` row with the same `job` id, status `changed`, `no_change` or
   `failed` with an `error` code (`post_failed`, `turn_failed`, `unparseable`, …), the real latency in `ms`, counts per
   op and refusal code, line diffs of both the subagent's result and the agent's own edit, and `sameAsMain`.
   A failed run is recorded once, never retried.

**The subagent's rules**, in its prompt and, where code can hold them, in the judging:

- A line recording something the owner explicitly asked for (a preference, a rule, "always", "never") starts with
  `[owner]`, after a list bullet if it has one. The tag is decided when the line is written and never judged again.
- A tagged line is never deleted. Any edit that leaves one of the tagged lines it found not as it was is refused as
  `owner_line_deleted` and counted in `taggedDeletions`, one per line, whatever it adds in its place: a `put` that
  swaps one tagged line for another is a deletion. The one exception is a `revise` of one tagged line in place: the
  document keeps its number of lines, exactly that line differs, and it is tagged before and after
  (`revisedInPlace`). Such a revise may change what the line says, not only shorten it: code cannot tell compression
  from a change of meaning, and the agent's own direct writes can do the same today, so it is counted as
  `taggedRevised` for the comparison rather than refused.
- When the change does not fit: compress wording, merge duplicates, drop what is no longer true, then move details to
  a separate document (`put` to `notes/<topic>`) with a pointer line in `memory` (`moved`, `movedWithPointer`). Never
  make room by deleting the oldest lines; a deletion at the top of the document is counted as `oldestDeleted`.
- Only `memory` is edited, besides `put`s of new documents; `forget` is refused.

**The observer.** After each completed turn of a `shadow` agent, in its chat and after each check session alike, one
more short session, also with no tools, answers
only `{"intent": true|false}`: did the owner ask for something to be kept, state a standing rule, or contradict the
memory. Its `memory.observe` row carries `intent`, `called` (read from the turn's own calls, not asked: a direct
write to `memory` or a `memory_update` call), `sampled` (always true in shadow) and `trigger`, or `failed` with a code.
`intent: true, called: false` is a missed intent. Cost: one small call per finished turn, checks included, on top of
one call per direct write (at most three per run); for an assistant that wakes every few minutes the observer is most
of it.

**Counting.** Due rows and heartbeats come from different code, so a run that never ran is a due row without a
`memory.shadow` row of the same `job`. Every trace row is counts and fixed codes only, and none is forwarded. The
document, the request and the proposed edits are the owner's data and stay in the agent's own `memory_shadow` table:

- **Kept 7 days**, pruned on every pass of the agent's object and as a run is queued, and deleted with the agent.
- **What the agent removes is redacted there too, never deleted.** Every write to `memory`, under any writer, compares
  the document before and after it: every line present before and absent after (a reworded line counts, so a
  `revise`'s whole old line goes, not only its `old`) is replaced by `[forgotten]` in every row of the agent's, queued,
  in flight or finished. In the three stored documents only lines equal to a removed line change (trailing whitespace
  ignored), so removing `- chai` leaves `- chai with milk` as it was. In the request, the agent's write and the
  proposed edits, each JSON string value is redacted the same way and, for a `revise`, the exact `old` text wherever it
  occurs; the JSON is parsed and written again, never edited as text. A line or fragment that is empty once whitespace,
  punctuation and symbols are taken out (`-`, `---`, `##`, a blank line) is not redacted: it carries nothing of the
  owner's and would blank the same marker everywhere. Any other line is redacted however short (`- Bob`, `- 3F`). Rows are never deleted for it, so due rows keep their heartbeats and the comparison keeps its documents.
  The run queued for the removing write itself keeps its text until it has been judged and is redacted as it finishes.
  Under `self` this is asked only when an earlier shadow left rows. The due row carries `redactedRows`; a redaction
  that fails, or meets a cell that does not parse, never fails the write and is a `memory.shadow_redact` row (`error`
  `redact_failed` or `unparsable_cell`, counts only).
- **One read path:** `GET /admin/memory-shadow?tenantId=…&agentId=…` with the operator's token
  (`cf/src/admin-memory-shadow.ts`), gated and audited exactly as `/admin/assistant-decisions`: a reason is required
  and a read whose audit row cannot be written is refused.
- **Clearing:** `DELETE /admin/memory-shadow?tenantId=…&agentId=…`, behind the same gate and audit (recorded as
  `DELETE /admin/memory-shadow`), deletes all of the agent's rows and marks at once and answers `deleted: N`; a second
  call answers `deleted: 0`. A run still queued is given a `cleared` heartbeat first and one in flight ends with
  `job_missing`, so due rows and heartbeats still balance; the count is also a `memory.shadow_clear` trace row. It clears
  what is kept and does **not** stop recording: while the mount says `shadow` the answer says `stillRecording: true`,
  and only setting `memoryWriter` back to `self` stops it. The route never changes the setting.

**Phase 2** (`subagent`) must apply the subagent's edits with the same function shadow judges them with (`simulate`),
its whole result written in one compare-and-set transaction against the document it was shown, so the
`taggedDeletions` and refusal counts gathered in shadow describe exactly what would have been written.

## Tests

Every `test/*.ts` runs in the deploy gate (`cf/scripts/verify-and-deploy.sh`).
A suite is a plain Node script that prints its results and exits non-zero on a
failure; copy the `check` helper from an existing suite such as
`test/mount-config.ts`. Suites must not need the network.

A new plugin comes with cases for at least:

- an entry in `everyPlugin` in `test/mount-config.ts`. That list is written by
  hand; a plugin missing from it is skipped by the checks that run over every
  plugin, and nothing reports the omission;
- its settings, through `validateMount`: a misspelt key is refused, and a
  complete mount is accepted;
- each tool's result and each error the model can receive;
- for a structured setting, a legal value that the plugin's own code can
  actually use. Checking the declaration against the validator only compares
  the schema with itself.
- `holds.activity` on a missing record, on a well-formed one, and on a corrupt
  one.

Before trusting a new case, break the code it guards and watch the suite report
one failure; then restore it. A case that cannot go red guards nothing.

**And never name a fixture after the thing under test.** A case for "the panel
picks the container mount by what it provides" is green before *and* after the
fix if its fixture mounts the `sandbox` plugin — because only the sandbox
declares `provides` today, so asking the name and asking the capability return
the same answer. The case that can go red mounts a container-providing plugin
called something else, next to a plugin called `sandbox` that declares nothing.
The same trap makes a guard over the real registry useless whenever every value
it distinguishes comes from a single plugin (`test/mount-config.ts`). Run
`npm run typecheck` too: it must print `0 new` and exit 0.

## Where things are

| What | Where |
|---|---|
| The contract | `src/plugins/types.ts` |
| The contract as one page | `node scripts/plugin-map.ts` |
| Registration | `cf/src/runtime.ts`, `AgentRuntime` constructor |
| Which plugins new agents get | `cf/src/runtime.ts`, `AgentRuntime.DEFAULT_MOUNTS` |
| Settings validation | `src/runtime/mount-config.ts` |
| Policy, credentials, pins, operations | `src/runtime/gateway.ts` |
| Model-facing tool names | `src/runtime/pi-tools.ts` (`offeredToolName`) |
| What an agent is holding, and the three sentences saying so | `src/runtime/held.ts`, `test/held.ts` |
| When an idle resource is taken, and the warning | `src/runtime/idle-lease.ts`, `test/idle-lease.ts` |
| Examples | `src/plugins/demo.ts`, `http.ts`, `github.ts` |
| Tools a mount learns from a server | `src/plugins/mcp.ts`, `src/runtime/mount-tools.ts`, `test/mcp-plugin.ts` |
| Tools generated from a manifest, filtered by the credential | `src/plugins/raft.ts`, `test/raft-plugin.ts` |
| A hook the plugin opens and registers on first use, its service behind one injected interface | `src/plugins/reminder.ts`, `test/reminder-plugin.ts` |
| Settings and activity tests | `test/mount-config.ts` |
| Version and plugin-id refusals | `test/mount-pin.ts` |
| Pushed events: limits and statuses | `src/runtime/inbound.ts` |
| Pushed events: route and admin calls | `cf/src/index.ts` |
| Pushed events: mount check, delivery, record | `cf/src/runtime.ts` (`receiveHook`), `src/runtime/gateway.ts` |
| Code after a turn, and wakes | `src/runtime/plugin-wakes.ts`, `cf/src/runtime.ts` (`#runPluginHooks`), `test/after-turn.ts` |
| An agent made for one job (profile) | `src/runtime/agent-profile.ts`, `src/plugins/raftbench.ts`, `test/raftbench-service.ts` |
