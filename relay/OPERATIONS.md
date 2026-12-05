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

**Restoring membership authority is unsupported until the approved RH-06 procedure exists.** There is no restore command and no
supported or documented copy-back procedure. A backup is a historical snapshot: installing it reactivates credentials replaced or
revoked since it was taken and resurrects removed members, and nothing can make that safe by checking the backup beforehand, because
authority can advance between a check and an install. Do not install a backup over a live or recoverable store.

`backup.mjs verify` proves **integrity** (files intact, schema valid, bootstrap binding) and prints the schema and revision for
diagnosis. It says nothing about **freshness** and is never authorization to restore. If membership authority is destroyed, that is
controlled authority reconstruction (an owner decision under RH-06) in which **every member credential must be treated as
compromised and reissued** before the relay is opened. Privileged manual replacement of the authority files, and whole-volume rollback,
are unsupported and not detected by this software.

Live tactical data is never restored; every restart creates a new protocol epoch and clients refresh.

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
files without rolling back membership. A relay build from before schema v2 cannot read a migrated store, so application rollback past
the migration is not supported (see *Storage authority*).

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
distinguishes first start from data loss), `.gumiho-membership.intent.json`, `.gumiho-membership.<uuid>.staged` and `.gumiho-membership.<uuid>.previous`
(only while a transaction is in flight or interrupted; `.previous` is a hard link to the pre-transaction state so recovery can validate the
whole transition), `.gumiho-membership.pre-v2.<digest>.bak` while a schema v1 migration is unfinished, which becomes
`.gumiho-membership.pre-v2.<digest>.committed` once schema v2 is committed. The `.committed` file is forensic evidence of the
one-way migration boundary and **must never be restored**: it holds credential hashes that may since have been revoked.
None of these contain plaintext credentials; intents hold identifiers and SHA-256 digests.

### Initialization
A production start (`main.mjs --config`) never creates a membership store. A brand-new store is created only by the explicit
`node src/main.mjs --init-membership <bootstrap-file> <membership-file>` (the installer runs it for a fresh install) and only in a
directory that holds no authority evidence at all: no membership file, identity marker, intent, staged/previous file or
pre-v2 copy. Development mode (`main.mjs <bootstrap> <membership> [port]`) initializes implicitly. If any evidence remains while the
membership file is missing the relay refuses to start (`membership_missing`); a v2 file without its identity marker
(`identity_marker_missing`) or with a foreign one (`store_identity_mismatch`) is never adopted. Removing the whole directory
contents, including the marker, is indistinguishable from a fresh install and is an operator-level risk this code cannot detect.

### Startup recovery
Under ownership and before any listener opens the relay: (1) validates and completes an interrupted transaction, (2) removes stray staged
files that never had an intent, (3) validates the store, (4) migrates schema v1. Completing a transaction (installed or staged) first
requires: intent well-formed; previous-state evidence present and matching its digest; next state matching the intent digest, store
identity and revision; schema, bootstrap binding and membership invariants valid; and the full transition rules from the previous state
(revision +1, same store, no provisioning record dropped inside a generation, generation unchanged or +1; v1 migrations must be exactly
equivalent). A matching digest alone never suffices. It refuses to start (exit 1, code printed) on corrupt or contradictory evidence, a
missing staged or previous file, a missing membership file in an initialized store, an unsupported schema, a bootstrap file that does not
match the store, or a v1 file where a v2 authority existed. Never "fix" these by deleting the intent or marker without first keeping a
copy and confirming which state is correct; authenticated service stays unavailable until resolved.

### Persistence outcomes
Anything that fails before the intent is installed is NOT_COMMITTED and leaves no residue. Once the intent rename has been attempted
and its absence cannot be proven, or any later step fails (intent directory sync, ownership re-check, replacement, directory sync,
finalization, cleanup), the outcome is COMMIT_UNCERTAIN: the relay becomes unhealthy and restart recovery decides. An out-of-band change
to the membership file is also COMMIT_UNCERTAIN. Ownership is re-verified before staging, before the replacement and before finalization.

Finalization order: remove the intent, synchronize the directory, remove the previous-state evidence, synchronize again; only then is
COMMITTED acknowledged. The previous-state evidence therefore outlives the intent until the intent removal is durable. If a crash or
failure leaves the installed next state with preserved previous-state evidence and no intent, startup validates that pair exactly like an
interrupted transaction (store identity, bootstrap binding, schema, invariants, revision and transition rules) before deleting the
evidence, and refuses to start (evidence preserved) if it does not hold. Previous-state evidence equal to the current state is residue of a
transaction that never installed and is removed.

### One-way migration boundary and rollback
Schema v1 -> v2 is **one-way**. Migration happens automatically on first start with this build through the same durable transaction,
keeps team and member identifiers, roles and credential hashes, creates the store identity, generation 1, revision 1 and the bootstrap
fingerprint, and **invalidates all outstanding invitations**. Afterwards:
- A schema v1 file found where the identity marker or a `.committed` migration record exists is refused (`unsafe_downgrade`): restoring
  the pre-migration file, or any historical v1 backup, would reactivate credentials revoked since and resurrect removed members.
  Retrying an *unfinished* migration (no marker, no sealed record) is the only supported v1 handling.
- A previous relay build cannot read a v2 file (it fails closed), so rolling the application back is **not supported** and there is no
  rollback procedure that preserves authority. Fix forward.
- There is no restore command or procedure (see *Restore*). `backup.mjs verify` output is diagnostic only: integrity, not freshness, and never
  permission to install a backup.
- If a historical state genuinely has to be reinstated (for example the current store is destroyed), that is controlled authority
  reconstruction, not a restore: it needs an explicit owner decision and the RH-06 recovery procedure, and **every member credential must
  be treated as compromised and reissued** before the relay is opened, because credentials replaced or revoked after the backup become
  valid again. Loss of later changes is never acceptable credential-revocation behavior.
No production migration has been performed or authorized.

### Offline credential replacement (`operator.mjs rotate-member`)
Bounded handoff only; the complete recoverable procedure is RH-06. The relay must be stopped. Order: the replacement is written to
`<output>.pending` and fsynced (with its directory) first, then membership commits, then the file is renamed to the output. The pending
file is deleted only when the outcome is provably NOT_COMMITTED. After a crash, an uncertain outcome or a lost response the pending file
remains; start the relay once (or just re-run the same command, which recovers first) and re-run the same `rotate-member` command: if the
pending credential matches committed authority the handoff is completed, otherwise the command refuses and keeps the file as evidence.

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
`release()`. `isOwnership(x)` is the only way storage APIs accept ownership. Mechanism: the owner opens and validates the exact lock file (regular, private, single link, path
identity) and the storage directory, then hands both descriptors to a helper (`sh` + `flock <fd>`) and closes its own copies; the
helper is the only holder and exits when the owner's pipe closes (graceful release, crash or SIGKILL). Because the directory is
locked as well, replacing the lock file cannot create a second independent owner; `assertHeld()` also checks the helper is running
(/proc state), the lock-file inode and the directory identity. Descendants of the owner never inherit the lock.

**`storage.mjs`**. `openMembershipAuthority({ownership, bootstrapToken, initialize?, clock?, hooks?}) -> authority` (synchronous; runs recovery,
explicit initialization (`initialize: true`) or migration; throws `AuthorityError.code` as listed above). `authority.state()` (deep copy of the committed envelope),
`identity()` `{storeId, generation, revision}`, `digest()`, `health()` `{state, reason}`, and
`commit(nextEnvelope) -> 'COMMITTED' | 'NOT_COMMITTED' | 'COMMIT_UNCERTAIN'` (never throws). Validation or any failure before
the intent is durable gives NOT_COMMITTED (staged residue removed); any failure after it gives COMMIT_UNCERTAIN and the authority
refuses further commits until restart recovery. `parseMembershipBytes`, `readMembershipFile(file, {bootstrapToken})` (read-only
validation of a non-authoritative copy), `migrateV1ToV2` and `OUTCOME` are also exported. `hooks(point)` is test-only fault
injection (`before-stage-sync, before-intent, before-intent-sync, after-intent, before-replace, after-replace, before-finalize, after-intent-unlink`) and is never wired to configuration.

**`core.mjs`**. `new RelayCore({bootstrapToken, state?, persist?, clock?})` takes a v2 envelope; `persist(nextEnvelope)` returns
`undefined | outcome | {outcome}` (a throw means NOT_COMMITTED); durable relays pass `authority.commit`. `core.authority`
`{storeId, generation, revision}`, `core.healthy`, `core.markUnhealthy(reason)` (shared unhealthy state: clears credentials,
sessions, publications and pings; every authenticated call then throws `RelayError(503, 'commit_uncertain')`), `exportState()`,
`verifyMember/verifyInvite/verifyBootstrap` (non-mutating authentication), `replaceCredential(token, {replacementToken})`,
`operatorReplaceCredential(memberId, newToken)` (operator only, never routed over HTTP), `restoreTeams(teams, clock)`,
`CAPABILITIES`, `RESERVED_CAPABILITIES`.

**Offline recovery integration (RH-06).** An offline operation must `acquireOwnership`, `openMembershipAuthority`, build a
`RelayCore` with `persist: authority.commit`, mutate only through core transactions, and `release()`. `operator.mjs`
`rotateMemberOffline` is the reference; it writes the pending handoff durably before committing, keeps it after any outcome other than provable NOT_COMMITTED and reconciles it on
re-run (test-only options `hooks`, `beforeHandoff`). Complete pending-output recovery is RH-06 scope.

**Entrypoint enforcement.** Authority files can only be read or written through `openMembershipAuthority`, which accepts
only a live ownership object, so `main.mjs`, `operator.mjs` and `backup.mjs` cannot bypass the lock. Hand edits and ad-hoc scripts
that write the files directly are unsupported and are not prevented by the kernel (the lock is advisory).
