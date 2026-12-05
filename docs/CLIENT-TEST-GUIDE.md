# GUMIHO 0.9.5-link.3 — member-management test candidate

Not the final 1.0 release. This candidate adds Link to the accepted 0.9.2 gameplay/HUD baseline.
Elytras, fishing and crystal PvP remain deferred. No server/game files or existing user configs
were changed during development.

## Choose one JAR per Minecraft instance

- Full GUMIHO: gumiho-neoforge-0.9.5-link.3-mc1.21.1.jar or the mc26.2 JAR.
  Includes all existing modules plus Link.
- Teammates: gumiho-link-0.9.5-link.3-mc1.21.1.jar or the mc26.2 JAR.
  Contains Link only: no aim, attack, bridge, combat HUD modules, mixins or GUMIHO presets.
- Do not install full GUMIHO and Link-only together. Both declare gumiho_link;
  NeoForge rejects duplicate mod IDs. Replace your previous GUMIHO JAR; retain it outside mods for rollback.
- Minecraft 1.21.1 uses Java 21 / NeoForge 21.1.248+. Minecraft 26.2 uses Java 25 / NeoForge 26.2.0.75+.
  Each JAR is restricted to its own Minecraft version. Neither belongs in the dedicated server's mods folder.

## Controls

| Default | Action |
| --- | --- |
| Right Alt (hold) | TAB-style Link panel; releasing hides it, movement stays available |
| Left Alt | Capture looked-at point (or own position in empty air), then choose ping kind/audience |
| F8 | Connection, Sharing, Ping and Team pages; Team > Manage opens member administration |
| Link settings > Keybinds | Opens Minecraft keybindings; change all three under GUMIHO Link |

The main GUMIHO menu also has a Link button on non-Combat pages.
Existing Minecraft key overrides are honored, not forcibly reset.
The hold panel truncates excess rows to stay on screen; F8 > Team offers previous/next
and Members/Pings views for all entries. Team > Manage provides role changes, removal,
own-key rotation and Founder transfer when your role permits. Tooltips describe clipped controls.
Use a GUI scale yielding at least 320 x 240 logical pixels for the settings screen.

## What Link shares

Connection starts only when you explicitly press Save + Connect. It never auto-connects at launch.
The private team roster shows names, roles and online presence; these are shared when connected.
Location and stats audiences start empty. Sharing selects exact roles, independently per category:
Founder, Co-founder, Inner Circle, Officer, Member. No privileged visibility bypass.

Stats are your own health/max health, hunger, aggregate armor durability percent and held item IDs.
No inventory contents, enemies, nearby-player feed, combat commands or module controls are sent.
Names and stats are member-reported, not Mojang-verified.

Changing privacy settings disconnects and clears the panel immediately. Reconnect to apply.
The relay clears remote state when it receives the disconnect; otherwise live data expires after
five seconds. People cannot be made to forget information they already received.
A stopped game-data feed also suspends sharing. Network/auth errors clear cached data.

Sensitive data requires both players to have a fresh matching server address hash and dimension.
Address aliases may not match; use the same server-list address. The hash is not a secret.
Single-player telemetry and pings are disabled in this candidate (roster/connection testing still works).
A manual ping deliberately shares that point even with continuous location sharing OFF.
Select recipients each time; pings expire after 30 seconds and are rate-limited.

## Local relay setup

GUMIHO-Link/relay is a separate Node.js 24+ process. No npm packages are needed.
Run from that folder:

    node src/main.mjs --init private-bootstrap.json
    node src/main.mjs private-bootstrap.json private-membership.json 8791

The first command refuses to overwrite an existing bootstrap file.
The relay binds 127.0.0.1 only. It is not publicly reachable and no firewall/TLS deployment was performed.

1. Open F8 > Connect. Endpoint: http://127.0.0.1:8791.
2. Owner only: copy the bootstrap token from private-bootstrap.json into the masked key field,
   enter display name and new team name, then Join / Create.
3. Creation replaces that draft with your own member key and saves it. It does not connect or upload.
4. Press Save + Connect.
5. F8 > Team > Copy single-use invite. Send that invite privately to the intended member.
6. On another LOCAL test client, paste the invite, enter a display name, then Join / Create.
   Connect after joining. Invitations expire in ten minutes.
7. Use the Share page to choose exact recipient roles; reconnect after a change.
8. Use Team > Manage for role changes, removal, your own key rotation and explicit Founder transfer.
   Destructive actions require confirmation; the relay independently authorizes every request.

For friends on other PCs, use the separate Proxmox LXC production bundle under
`relay/deploy/proxmox-lxc`; do not expose the development listener. In production the client
endpoint is the Caddy HTTPS address, such as `https://link.example.com`, never port 8791.

Client credentials are stored as plaintext in config/gumiho-link-private.json.
Keep that file private. It is separate from gumiho.json and excluded from all kit/HUD exports.
Do not include it in shared modpacks or post its contents. Forget member key disconnects and removes
the saved key; it does NOT revoke relay membership. Ordinary members must never receive the bootstrap key.
The relay stores token hashes and membership, not live telemetry. There is no end-to-end encryption claim.

## Acceptance checklist — user in-game test still needed

- Launch full and Link-only individually on each version; verify no duplicate mod installations.
- Check Right Alt hold/release, Left Alt ping chooser, F8, custom rebindings and restart persistence.
- Inspect 320x240 and 480x270 logical GUI layouts: no clipped footer, overlapping controls or hidden instructions.
- Verify saved kits/HUD layout and combat behavior remain unchanged from 0.9.2.
- Create/join a local team; sharing OFF should show roster but no location or stats.
- With two multiplayer clients on a LOCAL test server, allow MEMBER location but not stats; check exact visibility.
- Change dimension, disconnect, turn sharing off, stop relay, suspend a client: confirm old data disappears.
- Send each ping kind with selected roles, clear pings, check 30-second expiry.
- Verify Founder, Co-founder, Officer and Member accounts only see role-appropriate Manage controls.
- Promote/demote, remove a disposable member, rotate a disposable key and confirm old credentials fail.
- Transfer Founder to the Co-founder (or another member only when no Co-founder exists); confirm live state and invitations clear.
- Confirm a Link-only client has no combat/automation controls.
- Do not treat successful compilation/HTTP tests as proof of live game behavior.

## Remaining before 1.0

- Live in-game member-management acceptance and final role-policy review.
- Full-GUMIHO-only Nearby view (never relayed), before replacing the current tracker.
- Real two-Minecraft-client acceptance on both versions, including Link-only compatibility.
- Deploy the prepared PowerEdge Proxmox LXC, restrict its firewall, and complete public DNS/TLS acceptance.
- Create, verify and copy an encrypted relay backup off the LXC before inviting members.
- 0.9.9 freeze plus upgrade/rollback/modpack testing.

## Automated checks

Both native builds run existing combat, projectile, bridge, HUD, preset and startup regressions.
Link tests cover endpoint restrictions, bounded response bodies, no redirects, private settings,
local TTL expiry, the RH-01 action-lifecycle suite (see below) and a real Java-client/Node-relay exchange (independent audiences, role changes,
pings, context changes, frozen game feed, disconnect, credential revocation).
The 31-check relay suite covers all 25 role audience pairs, cross-team isolation,
epoch/sequence handling, limits, Founder transfer, production startup, trusted-proxy
validation, verified backups, offline key recovery and membership storage rollback.

## Link action lifecycle (RH-01)

Every management, ping, invite and provisioning request is a `LinkAction` owned by `LinkClient`, not by the screen that asked.

**Local terminal outcomes.** Each action ends in exactly one of `REJECTED`, `CANCELLED`, `SUCCESS`, `FAILED` or `UNKNOWN`.
Only queued (never transmitted) actions can be cancelled. `UNKNOWN` means a transmitted request could not be confirmed; no
outcome implies exactly-once remote mutation, and the client never retries a possibly committed mutation. For a credential-bearing
action `SUCCESS` only means the relay answered; whether the key was saved is `Result.handoff()`.

**Transport uncertainty.** Non-delivery is concluded only from explicit phase evidence from `LinkHttp` (`NotSent`: connection could
not be established, request could not be built, or the body is oversize). Exception causes are never searched. Timeouts, lost or
reset responses, interrupted calls, malformed answers and 5xx are `UNKNOWN`; for key-bearing actions they are typed
`UNCERTAIN_CREDENTIAL` (relay authority unknown: do not retry blindly).

**Relay errors.** Only an explicit list of known `status:code` pairs is action-local (400 validation codes, 403 `forbidden`,
404 `not_found`, 409 `cofounder_exists`/`name_in_use`/`relay_full`/`team_full`/`transfer_to_cofounder_first`, and the 429 codes
`ping_rate_limited`/`too_many_pings`/`too_many_invites`); those keep the session, roster and backoff. 409 `stale_sequence` and
`refresh_session` re-establish the session without teardown. 409 `publish_context_first` keeps the session, drops the cached
roster and lets the next cycle republish before any snapshot. 401, 5xx, relay-wide `rate_limited`, unknown 429/409/4xx codes and
malformed error bodies stay conservative (data cleared, backoff).

**Callback threads and locks.** Observers and the credential sink run only on the client's callback executor (the Minecraft client
thread in `LinkMod`), never while a `LinkClient` monitor is held and never inline. With no executor, or while it rejects work, the
notification and any credential receipt stay queued and are retried (`deliverPending()`, called every tick). Callbacks may re-enter
the client, also from other threads.

**Observer contract.** One replaceable presentation observer per action; the stored result is independent of it; it is notified at
most once (a late observer gets the stored result once); detach suppresses notification; a throwing observer is contained and counted
as notified. Screens use `LinkPresentation` tickets: closing, covering with a confirmation dialog, or replacing a screen revokes them.

**Credential receipts (not RH-03).** A key received from the relay (`ROTATE_TOKEN`, `PROVISION`) becomes a `Receipt` owned by the
client's in-memory ledger, bound to the originating action, connection generation and the owner's credential-settings revision.
The ledger entry is released only when the sink returns `Handoff.SAVED`. Other states stay owned and recoverable:
`PENDING` (not handed over yet), `SAVE_FAILED` (confirmed not persisted), `UNCERTAIN` (could not be established, or the sink threw)
and `CONFLICT` (the owner selected another credential after the operation began; preserved, never activated). Admission is bounded:
a credential-bearing action reserves one of 4 slots before it is sent, so capacity exhaustion refuses locally (`receipt_capacity`)
and never evicts a receipt. `release(id)` is the owner's explicit decision to drop one; `retryHandoff` re-offers it (both admitted
only for a settled receipt, see below). The ledger is
not durable: closing the game before a receipt is saved loses it (RH-03). Observers never receive the key.

**Confidentiality and recovery contract.** A received key is never copied, logged, shown in chat/status text or passed to any
owner callback automatically, whatever the handoff outcome (failed, uncertain, conflicting, screen closed). It stays in the
in-memory ledger. The Link screen's **Keys** tab lists unresolved receipts with their state (PENDING, SAVE_FAILED, UNCERTAIN,
CONFLICT) and offers deliberate, per-receipt actions only: *Retry local save* (re-offers the same key to the settings owner;
sends nothing to the relay and never repeats the rotation or join; the revision and ownership checks run again, so a newer
credential choice still produces CONFLICT), *Copy key* (confirmation dialog warning that the bearer key leaves Gumiho's private
storage; the copy neither activates, connects nor shares) and *Discard key* (confirmation dialog: "Discarding releases Gumiho's in-memory copy of this credential. Its persistence may be
uncertain. Losing this credential may prevent access to your relay membership." Discarding revokes nothing and reverses no remote operation).
A CONFLICT receipt is never activated by the client; owner-driven reconciliation is RH-03. The tab marker `Keys!` shows how many
receipts are held. The only other clipboard write in Link is the pre-existing, explicit single-use invite copy.

**Per-receipt handoff ownership (RH01-R01).** Each ledger entry carries one attempt state, guarded by the ledger lock:
`IDLE` (settled), `QUEUED` (an attempt task exists, the sink has not been entered) or `EXECUTING` (the sink is running). Every
attempt has a unique token captured by its task.

| Event | Allowed from | Result |
| --- | --- | --- |
| relay answers a credential-bearing action | (new entry) | `QUEUED`, state `PENDING`, token T1 |
| attempt task runs, token current and `QUEUED` | `QUEUED` | `EXECUTING` (sink called with no monitor held); no sink yet: `IDLE`, `PENDING` |
| sink returns `SAVED` | `EXECUTING` | entry removed (ownership released exactly once) |
| sink returns `SAVE_FAILED`/`UNCERTAIN`/`CONFLICT`, returns null, throws or fails | `EXECUTING` | `IDLE` with that state (null/throw/Error = `UNCERTAIN`); receipt retained |
| `retryHandoff(id)` | `IDLE` only | state `PENDING`, `QUEUED`, new token; otherwise refused, nothing is enqueued |
| `release(id)` / `release(id,expectedState)` | `IDLE` only (and state equals `expectedState` if given) | entry removed; refused while `QUEUED` or `EXECUTING` |
| executor rejects the task | `QUEUED` | task stays in the outbox, attempt stays `QUEUED`; `deliverPending()` retries it; no second attempt, no ownership loss |

A task whose token is no longer current, or whose attempt is no longer `QUEUED` (stale or replayed), does nothing; a completion
applies only to the attempt that is still `EXECUTING` under its own token. Receipts are independent: one receipt's attempt never
blocks another's retry or release. Capacity counts ledger entries plus reservations; attempts never change either. An executing
filesystem operation is never cancelled. In the Keys tab, *Discard key* is refused while an attempt is queued or executing
("Persistence pending or in progress"), the confirmation re-validates the request id and the state the owner was shown when it is
accepted, and a stale confirmation can never release a different receipt. Deterministic coverage: `LinkOwnershipTest` (hand-driven
client-thread executor, latch-blocked sink, replayed stale tasks, barrier-released concurrent retries).

**Uncertain persistence.** UNCERTAIN means the write may or may not have reached disk, so the private file and the active
(in-memory) settings can differ; the receipt is retained and the UI says "may or may not". Do not resend the remote request.
Likewise a failed save of a change that only narrows sharing keeps the narrower sharing active in memory while the file may still
hold the older, broader preference until the next successful save. Crash-safe reconciliation and durable privacy persistence are not
implemented here (RH-03).

**Shutdown.** `LinkMod` does not call `LinkClient.close()` on game exit; `close()` itself is implemented and tested (queued actions
cancel, transmitted ones complete, queued notifications persist). Wiring it to a verified NeoForge shutdown event, and flushing
unsaved receipts at that point, is an outstanding lifecycle integration that belongs with RH-03 and needs Coordinator review.

**Settings handoff.** `LinkCredentialHandoff` builds a validated copy, persists it atomically and reads it back; only a verified save
publishes the copy and advances the credential revision, and previous settings objects are never mutated. Unrelated settings are
copied over. A provisioned key is activated only if the owner's credential revision is unchanged, with sharing reset to OFF; a rotated
key additionally requires the active key to still be the one it replaces. Nothing here connects or enables sharing; an
already-requested connection continues with a rotated key, an explicit disconnect is never undone. `LinkMod.commitSettings` applies
the same rule to owner-initiated changes, except that a change that only narrows sharing stays active in memory if the save fails.

The suites run inside `linkRegression` (so inside `check`) against a synthetic loopback relay and a temporary directory; they need no
Node, Minecraft, network or real credentials: `LinkLifecycleTest` (actions, outcomes, shutdown), `LinkCredentialTest` (ownership,
handoff, conflicts, capacity) and `LinkDispatchTest` (lock-free dispatch, cross-thread reentry, executor rejection, observer
contract, cancellation races, transport phases, relay error semantics). Not covered, deliberately: crash-durable pending credentials
(RH-03), recoverable invitation/founder provisioning (RH-07), and real Minecraft screens (the screens and `LinkMod` are compiled by
the native build but their rendering, confirmation dialogs and `Screen.removed()` wiring need live client acceptance).

### Interfaces proposed for RH-03 and RH-07 (not yet owner-accepted)

- Submission: `LinkClient.<action>(..., Consumer<LinkAction.Result> observer)` returns a `LinkAction` (never null); a local refusal is
  already terminal with `admitted()==false` (`not_connected`, `queue_full`, `receipt_capacity`, `closed`). `provision(endpoint, credential, name, team, observer)`.
- Identity: `id`, `type`, `connectionGeneration`, `contextGeneration`, `settingsRevision`, `credentialBinding` (credential class only)
  and `state` (QUEUED, TRANSMITTED, TERMINAL). `Result` carries outcome, `LinkError.Kind`, status, bounded relay code, `transmitted`, `handoff`.
- Observers: `observe(consumer)` (replaces) returning `Subscription.detach()`; `result()` for the stored outcome.
- Credential ownership: `setCredentialSink(CredentialSink)` where `accept(Receipt)` returns a `Handoff`; `setSettingsRevisionSource(LongSupplier)`;
  `unresolvedReceipts()`, `retryHandoff(id)` (local re-offer only), `release(id)`. RH-03 should replace the file-backed sink with its durable
  pending-credential service and keep `Receipt`/`Handoff` as the acknowledgement contract: acknowledge `SAVED` only after durable
  persistence. RH-07 should create receipts for invitation/founder provisioning through the same ledger so ownership stays single.
- Errors: `LinkError.classify(Throwable, credentialBearing)` yields kind, status, code, `delivered`, `outcome()`, `preservesConnection()`.
- Invalidation: `connect`, `disconnect`, context change, stalled game feed and `close` cancel only queued actions (`CANCELLED`, reason code);
  a transmitted action always reports its own result.
- Capability/authority metadata: not consumed; RH-02 has published no contract.

Reproduce Java/relay integration from either source project with:

    gradlew build linkIntegration -PlinkNode=<absolute node executable> -PlinkFixture=<absolute GUMIHO-Link/relay/fixtures/java-fixture.mjs>

The test creates ephemeral loopback services/credentials and closes them. It does not start a
persistent relay or connect to your Minecraft instance.
