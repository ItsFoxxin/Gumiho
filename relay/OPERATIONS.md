# GUMIHO Link relay operations

This package targets an unprivileged Proxmox LXC with Node.js 24+ and Caddy. It is a
separate service; no JAR belongs in the Minecraft server's `mods` directory.

## Files and trust boundary

- `/opt/gumiho-link/relay`: immutable application code, owned by root.
- `/etc/gumiho-link/relay.json`: paths, port and exact public hostname; no credential.
- `/var/lib/gumiho-link/private-bootstrap.json`: team-creation credential, mode 0600.
- `/var/lib/gumiho-link/private-membership.json`: member token hashes and roles, mode 0600.
- Live coordinates, stats and pings are memory-only and disappear on restart.
- Node listens only on `127.0.0.1`; Caddy is the TLS/public boundary.

## First start

Edit `/etc/gumiho-link/relay.json` and Caddy's site so their hostnames match exactly.
Then:

    systemctl enable --now caddy
    systemctl enable --now gumiho-link
    systemctl status gumiho-link --no-pager
    journalctl -u gumiho-link -n 50 --no-pager
    node /opt/gumiho-link/relay/src/healthcheck.mjs /etc/gumiho-link/relay.json
    curl --fail --silent --show-error https://link.example.com/health

The health response contains `ok`, `protocol`, the additive `authority` identity (`storeId`, `generation`, `state`) and
`capabilities`; an unhealthy authority answers HTTP 503 with `error: "commit_uncertain"` (restart the service to run recovery).
Set the client's endpoint to `https://link.example.com`. Only the owner reads the
bootstrap file to create the first team. Never send that bootstrap key to members.

## Backups

Backups need exclusive storage ownership (see *Storage authority* below), so stop the service first
(`systemctl stop gumiho-link`) and start it again afterwards. Create a root-only destination and run:

    install -d -m 0700 /var/backups/gumiho-link/snapshots
    node /opt/gumiho-link/relay/src/backup.mjs create \
      /etc/gumiho-link/relay.json /var/backups/gumiho-link/snapshots

Verify any backup before relying on it:

    node /opt/gumiho-link/relay/src/backup.mjs verify \
      /var/backups/gumiho-link/snapshots/<backup-directory>

Backups contain the bootstrap secret and member token hashes. Encrypt them off-host and
do not place them in a normal shared Proxmox backup store without access controls.

## Restore

1. Verify the selected backup.
2. Stop the service: `systemctl stop gumiho-link`.
3. Create a fresh backup of the current `/var/lib/gumiho-link` directory before replacing anything.
4. Copy the verified `private-bootstrap.json` and optional `private-membership.json` into
   `/var/lib/gumiho-link`, owned by `gumiho-link:gumiho-link` with mode 0600. Remove any leftover
   `.gumiho-membership.intent.json` / `.staged` files only after keeping a copy (see *Storage authority*).
5. Start the service and run both health checks.

Restoring rolls membership back to that snapshot. All clients refresh because every relay
restart creates a new protocol epoch. Live tactical data is never restored.

## Lost member or Founder key

If a member cannot authenticate, first list identities without exposing credentials:

    node /opt/gumiho-link/relay/src/operator.mjs list /etc/gumiho-link/relay.json

Offline recovery must be performed with the service stopped:

    systemctl stop gumiho-link
    node /opt/gumiho-link/relay/src/operator.mjs rotate-member \
      /etc/gumiho-link/relay.json <member-uuid> /root/private-recovery.json ROTATE_MEMBER_KEY
    systemctl start gumiho-link

The replacement key is written once to the requested mode-0600 file and is never printed.
Transfer it privately, confirm the member saved it, then securely delete the handoff file.
The old key stops working immediately.

## Updates and rollback

Before an update, create and verify a membership backup. The installer preserves the
existing config and bootstrap credential, saves an application/config tarball, and keeps
one adjacent `.codex-original` copy of an existing systemd unit. After updating, run the
automated tests, restart the service and verify local/public health. Roll back application
files without rolling back membership unless state recovery is specifically required.

Never expose port 8791, run Node as root, log bearer headers, or put private JSON files in
a modpack/source archive. Caddy and Proxmox firewall logs should not record request bodies
or authorization headers.

## Storage authority (RH-02)

### Platform and filesystem assumptions
- Linux only, local filesystem for `/var/lib/gumiho-link` (no NFS/SMB/FUSE/overlay-network storage: the contract
  needs working `flock(2)`, atomic `rename(2)` and directory `fsync`). Windows and macOS are not supported for the
  production relay; the Node test suite's ownership tests need Linux and util-linux `flock(1)`.
- util-linux `flock` at `/usr/bin/flock` (or `/bin/flock`) is required and checked at start; install `util-linux`
  if the container image lacks it. The relay fails closed without it.
- Process-crash tests do not prove behavior across physical power loss; durability rests on `fsync` of file
  contents and of the directory on the filesystem's own guarantees.

### Exclusive ownership
Every process that reads or mutates membership authority holds an exclusive kernel `flock` on
`.gumiho-membership.lock` in the membership directory for its whole lifetime: the relay (`main.mjs`), offline
operator commands, `backup.mjs create`, and any future restore entrypoint. The lock file is created mode 0600,
is never deleted or renamed, and a stale file left by a crash is harmless because the kernel releases the lock when
the owner dies. A second owner fails immediately with `ownership_conflict` (the old `requireStopped()` port probe
remains only as a secondary diagnostic). Consequences:
- `backup.mjs create` and `operator.mjs list|rotate-member` now **require the relay to be stopped** (they used to run
  beside it). `backup.mjs verify` reads only the backup directory and needs no ownership.
- Run operator and backup commands so that new files belong to the service user; when run as root the tool
  gives the files it creates the owner of the storage directory automatically.
- Do not remove or recreate `.gumiho-membership.lock` while a process is running. The owner detects replacement and
  stops committing; a relay that loses ownership exits with status 1 (systemd restarts it).
- Do not copy or edit `private-membership.json` by hand while any process owns the directory.

### Files in the membership directory
`private-membership.json` (schema v2, authoritative), `.gumiho-membership.identity.json` (store-identity marker,
distinguishes first start from data loss), `.gumiho-membership.intent.json` and `.gumiho-membership.<uuid>.staged`
(only while a transaction is in flight or interrupted), `.gumiho-membership.pre-v2.<digest>.bak` (copy of the schema v1
file taken before migration). None of these contain plaintext credentials; intents hold identifiers and SHA-256 digests.

### Startup recovery
Under ownership and before any listener opens the relay: (1) completes an interrupted transaction (current file equals
the intent's next digest, or equals the previous digest with a valid staged next state), (2) removes stray staged files
that never had an intent, (3) validates the store, (4) migrates schema v1 or initializes a brand-new store.
It refuses to start (exit 1, code printed) on corrupt or contradictory intents, a missing staged file, an unexpectedly
missing membership file in an already-initialized store (`membership_missing`), an unsupported schema, a bootstrap
file that does not match the store, a store identity mismatch, or a v1 file in an already-migrated store. Never
"fix" these by deleting the intent or marker without first keeping a copy and confirming which state is correct.

### Schema v1 -> v2 migration and rollback limits
Migration happens automatically on first start with this build, through the same durable transaction. It keeps team
and member identifiers, roles and credential hashes, creates the store identity, generation 1, revision 1 and the
bootstrap fingerprint, and **invalidates all outstanding invitations**. Before migrating it saves the v1 file as
`.gumiho-membership.pre-v2.<digest>.bak`. A relay from before this change rejects a v2 file (fail closed), so rolling the
application back requires: stop the service, restore the saved v1 file (and remove the marker, intent and staged files
only as part of that deliberate rollback), then start the old build. Credential replacements and other changes made
after migration are lost by such a rollback. Restoring an older v1 backup over a migrated store with this build is
refused (`unsafe_downgrade`). There is no supported restore command yet and exact-current backup freshness evidence
belongs to RH-06: restore remains the manual procedure above, with the service stopped.
No production migration has been performed or authorized.

### Staged availability warning
This build disables legacy invitation, founder and credential-rotation mutations (see `docs/LINK-PROTOCOL.md`)
before the recoverable provisioning endpoints exist. Do not deploy it by itself; first-team and invitation
provisioning are unavailable until those packages land. Offline member recovery (`rotate-member`) still works.

## Shared interface contracts (pinned for later packages)

All modules are in `relay/src/`. Do not add a second persistence or ownership path.

**`membership-schema.mjs`** (pure). `SCHEMA_VERSION=2`, `MAX_STORE_BYTES=2097152`, `MAX_PROVISIONING_RECORDS=2048`
(per generation, a reviewable parameter). `validateEnvelope(state)` (exact keys `version, storeId, generation, revision,
bootstrapFingerprint, provisioning:{records[]}, teams[]`; throws `SchemaError`), `validateProvisioningRecord/validateProvisioning`
(structure only: `{id: sha256 hex, kind: JOIN|FOUNDER, state: RESERVED|COMMITTED|REVOKED, teamId|null, memberId|null, revision}`,
unique ids, at most 2048; RH-07 owns the semantics), `serializeMembership(state)` -> deterministic `Buffer` (throws above 2 MiB),
`digestBytes`, `isCanonicalRevision/parseRevision/nextRevision` (canonical decimal string, no leading zeros, at most 2^63-1),
`bootstrapFingerprint(token)`, `newEnvelope({bootstrapToken, storeId, generation, revision, teams, provisioning})`,
`validateTransition(previous, next)`: same store and bootstrap binding, revision exactly previous+1, generation unchanged or +1
(**future generation advancement: RH-07 must commit generation+1 through `authority.commit`**), and inside a generation no record id may disappear.

**`storage-lock.mjs`**. `acquireOwnership(membershipFile, {purpose, timeoutMs}) -> Promise<Ownership>`; rejects with
`OwnershipError.code` in `ownership_conflict | flock_missing | lock_file_unusable | unsupported_platform | acquire_timeout | flock_failed`.
`Ownership`: `directory` (canonical), `membershipFile`, `lockFile`, `held`, `assertHeld()` (throws `ownership_lost`), `onLost(cb)`,
`release()`. `isOwnership(x)` is the only way storage APIs accept ownership. Mechanism: a helper process holds the
`flock` and exits when the owner's pipe closes (graceful release, crash or SIGKILL).

**`storage.mjs`**. `openMembershipAuthority({ownership, bootstrapToken, clock?, hooks?}) -> authority` (synchronous; runs recovery,
initialization or migration; throws `AuthorityError.code` as listed above). `authority.state()` (deep copy of the committed envelope),
`identity()` `{storeId, generation, revision}`, `digest()`, `health()` `{state, reason}`, and
`commit(nextEnvelope) -> 'COMMITTED' | 'NOT_COMMITTED' | 'COMMIT_UNCERTAIN'` (never throws). Validation or any failure before
the intent is durable gives NOT_COMMITTED (staged residue removed); any failure after it gives COMMIT_UNCERTAIN and the authority
refuses further commits until restart recovery. `parseMembershipBytes`, `readMembershipFile(file, {bootstrapToken})` (read-only
validation of a non-authoritative copy), `migrateV1ToV2` and `OUTCOME` are also exported. `hooks(point)` is test-only fault
injection (`before-stage-sync, before-intent, after-intent, before-replace, after-replace, before-finalize`) and is never wired to configuration.

**`core.mjs`**. `new RelayCore({bootstrapToken, state?, persist?, clock?})` takes a v2 envelope; `persist(nextEnvelope)` returns
`undefined | outcome | {outcome}` (a throw means NOT_COMMITTED); durable relays pass `authority.commit`. `core.authority`
`{storeId, generation, revision}`, `core.healthy`, `core.markUnhealthy(reason)` (shared unhealthy state: clears credentials,
sessions, publications and pings; every authenticated call then throws `RelayError(503, 'commit_uncertain')`), `exportState()`,
`verifyMember/verifyInvite/verifyBootstrap` (non-mutating authentication), `replaceCredential(token, {replacementToken})`,
`operatorReplaceCredential(memberId, newToken)` (operator only, never routed over HTTP), `restoreTeams(teams, clock)`,
`CAPABILITIES`, `RESERVED_CAPABILITIES`.

**Offline recovery integration (RH-06).** An offline operation must `acquireOwnership`, `openMembershipAuthority`, build a
`RelayCore` with `persist: authority.commit`, mutate only through core transactions, and `release()`. `operator.mjs`
`rotateMemberOffline` is the reference; it keeps its `.pending` handoff file when the outcome is COMMIT_UNCERTAIN because
restart recovery may have committed the credential it contains. Complete pending-output recovery is RH-06 scope.

**Entrypoint enforcement.** Authority files can only be read or written through `openMembershipAuthority`, which accepts
only a live ownership object, so `main.mjs`, `operator.mjs` and `backup.mjs` cannot bypass the lock. Hand edits and ad-hoc scripts
that write the files directly are unsupported and are not prevented by the kernel (the lock is advisory).
