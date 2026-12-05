import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { RelayCore, RelayError, credential } from '../src/core.mjs';
import * as backupModule from '../src/backup.mjs';
import * as storageModule from '../src/storage.mjs';
import { createBackup, verifyBackup } from '../src/backup.mjs';
import { rotateMemberOffline } from '../src/operator.mjs';
import { OUTCOME, openMembershipAuthority, readMembershipFile } from '../src/storage.mjs';
import { acquireOwnership, LOCK_FILENAME } from '../src/storage-lock.mjs';
import { digestBytes, newEnvelope, serializeMembership } from '../src/membership-schema.mjs';
import { childrenOf, eventually, openAuthority, productionFixture, startRelay, syntheticBootstrap, tempDir } from '../test-support/authority.mjs';
import { membershipPathsFor } from '../test-support/paths.mjs';

const ID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const setup = t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  return { directory, file, bootstrapToken: syntheticBootstrap(), ...membershipPathsFor(file) };
};
const reopen = (t, f, extra = {}) => openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken, ...extra });
const listDir = directory => fs.readdirSync(directory).sort();
const denied = (action, status, code) => assert.throws(action, e => e instanceof RelayError && e.status === status && e.code === code);
function writeV1(f) {
  const hash = n => String(n).repeat(64).slice(0, 64);
  const v1 = { version: 1, teams: [{ id: ID(1), name: 'Foxes', members: [
    { id: ID(2), name: 'Founder', role: 'FOUNDER', tokenHash: hash(1) }, { id: ID(3), name: 'Member', role: 'MEMBER', tokenHash: hash(3) }],
    invites: [{ id: ID(5), tokenHash: hash(4), issuerId: ID(2), expiresAt: Date.now() + 600000 }] }] };
  fs.writeFileSync(f.file, JSON.stringify(v1), { mode: 0o600 });
  return v1;
}
/** Migrated store with an authoritative hardened mutation; returns the historical v1 bytes. */
async function hardened(t, f, mutate) {
  const v1 = writeV1(f), v1Bytes = fs.readFileSync(f.file);
  const ctx = await reopen(t, f);
  mutate(ctx.core);
  await ctx.release();
  return { v1, v1Bytes };
}
const restoreHistorical = (f, bytes) => { fs.writeFileSync(f.file, bytes, { mode: 0o600 }); };

// ================================================================== Finding 1: one-way migration boundary
test('F1: credential rotation then historical schema v1 restore is refused (revoked credential stays revoked)', async t => {
  const f = setup(t), next = credential();
  const { v1Bytes } = await hardened(t, f, core => {
    // Replace the Member's credential; the old v1 hash must never become active again.
    const state = core.exportState(), member = state.teams[0].members.find(m => m.role === 'MEMBER');
    core.operatorReplaceCredential(member.id, next);
  });
  assert.ok(listDir(f.directory).some(n => n.endsWith('.committed')), 'migration evidence is sealed after commit');
  assert.ok(!listDir(f.directory).some(n => n.endsWith('.bak')));
  restoreHistorical(f, v1Bytes);
  await assert.rejects(reopen(t, f), e => e.code === 'unsafe_downgrade');
  fs.unlinkSync(f.markerFile);                           // even with the identity marker removed as well
  await assert.rejects(reopen(t, f), e => e.code === 'unsafe_downgrade');
  assert.deepEqual(fs.readFileSync(f.file), v1Bytes, 'refusal never rewrites the file');
});

test('F1: member removal then historical restore is refused (removed member is not resurrected)', async t => {
  const f = setup(t);
  const { v1Bytes } = await hardened(t, f, core => {
    const state = core.exportState(), founderToken = credential();
    core.operatorReplaceCredential(state.teams[0].members.find(m => m.role === 'FOUNDER').id, founderToken);
    core.remove(founderToken, state.teams[0].members.find(m => m.role === 'MEMBER').id);
  });
  restoreHistorical(f, v1Bytes);
  await assert.rejects(reopen(t, f), e => e.code === 'unsafe_downgrade');
});

test('F1: interrupted migration - before committed authority retry is allowed, after committed authority downgrade is refused', async t => {
  const before = setup(t); const v1 = writeV1(before); const bytes = fs.readFileSync(before.file);
  await assert.rejects(reopen(t, before, { hooks: name => { if (name === 'before-intent') throw new Error('x'); } }), e => e.code === 'migration_failed');
  assert.deepEqual(fs.readFileSync(before.file), bytes, 'v1 is still the only authority');
  assert.equal(fs.existsSync(before.markerFile), false);
  assert.equal((await reopen(t, before)).authority.identity().revision, '1');   // migration retry is permitted here
  const after = setup(t); writeV1(after); const afterBytes = fs.readFileSync(after.file);
  await assert.rejects(reopen(t, after, { hooks: name => { if (name === 'after-replace') throw new Error('x'); } }), e => e.code === 'migration_failed');
  await (await reopen(t, after)).release();                                        // recovery completes migration
  restoreHistorical(after, afterBytes);
  await assert.rejects(reopen(t, after), e => e.code === 'unsafe_downgrade');
  assert.deepEqual(readMembershipFile(before.file, { bootstrapToken: before.bootstrapToken }).envelope.teams[0].members, v1.teams[0].members);
});

test('F1: a different schema v1 file next to unfinished migration evidence needs manual review', async t => {
  const f = setup(t); writeV1(f);
  await assert.rejects(reopen(t, f, { hooks: name => { if (name === 'before-intent') throw new Error('x'); } }), e => e.code === 'migration_failed');
  const other = JSON.parse(fs.readFileSync(f.file, 'utf8')); other.teams[0].name = 'Changed';
  fs.writeFileSync(f.file, JSON.stringify(other), { mode: 0o600 });
  await assert.rejects(reopen(t, f), e => e.code === 'migration_evidence_conflict');
});

const backupCli = fileURLToPath(new URL('../src/backup.mjs', import.meta.url));
const runCli = args => new Promise(resolve => {
  const child = spawn(process.execPath, [backupCli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
  child.once('exit', code => resolve({ code, out, err }));
});
for (const [label, advance] of [
  ['credential replacement', (core, f) => core.operatorReplaceCredential(f.owner.memberId, credential())],
  ['member removal', (core, f) => { const token = credential(); core.operatorReplaceCredential(f.owner.memberId, token);
    const bob = core.join(core.invite(token).token, { displayName: 'Bob' }); core.remove(token, bob.memberId); }]
]) test(`F1: a backup taken before ${label} can never be authorized for installation; restoration is unsupported`, async t => {
  const f = await productionFixture(t);
  const backups = path.join(f.root, 'backups'); fs.mkdirSync(backups, { mode: 0o700 });
  const earlier = await createBackup(f.configFile, backups);                         // 1. backup at revision N
  const verified = verifyBackup(earlier);
  assert.equal(verified.authority.revision, '2');
  const cli = await runCli(['verify', earlier]);
  assert.equal(cli.code ?? 0, 0);
  assert.match(cli.out, /INTEGRITY verified/); assert.match(cli.out, /NOT authorization to restore/); assert.match(cli.out, /unsupported until RH-06/);
  assert.doesNotMatch(cli.out, /RESTORABLE|safe to restore/i);
  const ctx = await openAuthority(t, { file: f.membershipFile, bootstrapToken: f.bootstrapToken });
  advance(ctx.core, f);                                                              // 2. authority advances
  const advanced = { digest: ctx.authority.digest(), revision: ctx.authority.identity().revision, file: fs.readFileSync(f.membershipFile) };
  await ctx.release();
  assert.ok(Number(advanced.revision) > 2);
  // 3. no supported command authorizes installing the earlier backup
  assert.equal(backupModule.checkRestore, undefined); assert.equal(storageModule.assessRestore, undefined);
  for (const args of [['check-restore', f.configFile, earlier], ['restore', f.configFile, earlier]]) {
    const result = await runCli(args);
    assert.notEqual(result.code, 0); assert.match(result.err, /Usage: backup\.mjs create .* \| verify/);
    assert.doesNotMatch(result.out, /RESTORABLE/);
  }
  const docs = fs.readFileSync(fileURLToPath(new URL('../OPERATIONS.md', import.meta.url)), 'utf8');
  assert.doesNotMatch(docs, /check-restore|RESTORABLE/);
  assert.match(docs, /Restoring membership authority is unsupported until the approved RH-06 procedure exists/);
  // 4. current authority is untouched by every attempt
  const after = await openAuthority(t, { file: f.membershipFile, bootstrapToken: f.bootstrapToken });
  assert.equal(after.authority.digest(), advanced.digest); assert.deepEqual(fs.readFileSync(f.membershipFile), advanced.file);
  assert.throws(() => after.core.session(f.owner.token), e => e.status === 401);   // revoked credential stays revoked
  await after.release();
  // 5. historical schema v1 restoration stays rejected (see the unsafe_downgrade tests above)
  const v1 = Buffer.from(JSON.stringify({ version: 1, teams: [] }));
  fs.writeFileSync(f.membershipFile, v1, { mode: 0o600 });
  await assert.rejects(openAuthority(t, { file: f.membershipFile, bootstrapToken: f.bootstrapToken }), e => e.code === 'unsafe_downgrade' || e.code === 'invalid_store');
});

// ================================================================== Finding 2: classification
const patchRename = (decide) => {
  const original = fs.renameSync;
  fs.renameSync = (from, to) => decide(original, from, to);
  return () => { fs.renameSync = original; };
};
test('F2: intent rename provably not installed -> NOT_COMMITTED; installed but directory sync fails -> COMMIT_UNCERTAIN', async t => {
  const f = setup(t), ctx = await reopen(t, f);
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  const before = fs.readFileSync(f.file);
  let restore = patchRename((original, from, to) => { if (String(to).endsWith('.intent.json')) throw new Error('EIO before rename'); return original(from, to); });
  try { denied(() => ctx.core.replaceCredential(founder.token, { replacementToken: credential() }), 503, 'storage_unavailable'); } finally { restore(); }
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(listDir(f.directory), ['.gumiho-membership.identity.json', '.gumiho-membership.lock', 'private-membership.json']);
  assert.equal(ctx.core.healthy, true);
  // rename takes effect but reports failure: the evidence may exist, so this is uncertain
  restore = patchRename((original, from, to) => { original(from, to); if (String(to).endsWith('.intent.json')) throw new Error('EIO after rename'); });
  const replacement = credential();
  try { denied(() => ctx.core.replaceCredential(founder.token, { replacementToken: replacement }), 503, 'commit_uncertain'); } finally { restore(); }
  assert.equal(ctx.core.healthy, false);
  assert.ok(fs.existsSync(f.intentFile));
  await ctx.release();
  const recovered = await reopen(t, f);
  assert.equal(recovered.core.session(replacement).self.id, founder.memberId);
});

test('F2: intent installed but its directory synchronization fails -> COMMIT_UNCERTAIN with forward-recoverable evidence', async t => {
  const f = setup(t);
  let armed = false;
  const ctx = await reopen(t, f, { hooks: name => { if (armed && name === 'before-intent-sync') throw new Error('EIO fsync(dir)'); } });
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' }), replacement = credential();
  armed = true;
  denied(() => ctx.core.replaceCredential(founder.token, { replacementToken: replacement }), 503, 'commit_uncertain');
  assert.ok(fs.existsSync(f.intentFile) && listDir(f.directory).some(n => n.endsWith('.staged')) && listDir(f.directory).some(n => n.endsWith('.previous')));
  await ctx.release();
  assert.equal((await reopen(t, f)).core.session(replacement).self.id, founder.memberId);
});

test('F2: out-of-band change of the authoritative file is detected as uncertain before any evidence is written', async t => {
  const f = setup(t), ctx = await reopen(t, f);
  ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  fs.appendFileSync(f.file, ' ');
  const outcome = ctx.authority.commit({ ...ctx.core.exportState(), revision: '3' });
  assert.equal(outcome, OUTCOME.COMMIT_UNCERTAIN);
  assert.equal(ctx.authority.health().state, 'UNHEALTHY');
  assert.ok(!fs.existsSync(f.intentFile));
  assert.ok(!listDir(f.directory).some(n => n.endsWith('.staged') || n.endsWith('.previous')));
});

test('F2: the lock is re-verified at the replacement boundary; a lost owner never replaces authority', async t => {
  const f = setup(t); let armed = false, ctx;
  const running = pid => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return !['Z', 'X'].includes(s[s.lastIndexOf(')') + 2]); } catch { return false; } };
  ctx = await reopen(t, f, { hooks: name => {
    if (!armed || name !== 'after-intent') return;
    const pid = ctx.ownership.helperPid; process.kill(pid, 'SIGKILL');
    for (const end = Date.now() + 2000; running(pid) && Date.now() < end;) { /* wait for the kernel to retire the helper */ }
  } });
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  const before = fs.readFileSync(f.file);
  armed = true;
  // The helper dies after the intent became durable: the replacement is refused (uncertain, fail closed).
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.throws(() => { for (let i = 0; i < 200; i++) { ctx.core.replaceCredential(founder.token, { replacementToken: credential() }); } },
    e => e instanceof RelayError && e.code === 'commit_uncertain');
  assert.deepEqual(fs.readFileSync(f.file), before);
});

// ================================================================== Finding 3: lock ownership integrity
test('F3: replacing the lock file cannot create an independent owner; the original owner stops committing', async t => {
  const f = setup(t), ctx = await reopen(t, f);
  fs.unlinkSync(f.lockFile); fs.writeFileSync(f.lockFile, '', { mode: 0o600 });
  await assert.rejects(acquireOwnership(f.file), e => e.code === 'ownership_conflict');   // storage directory lock still excludes
  assert.throws(() => ctx.ownership.assertHeld(), e => e.code === 'ownership_lost');
  assert.equal(ctx.authority.commit({ ...ctx.core.exportState(), revision: '2' }), OUTCOME.NOT_COMMITTED);
});

test('F3: the kernel lock protects the validated inode (descriptor passing, not path re-resolution)', async t => {
  const f = setup(t), owner = await acquireOwnership(f.file), inode = fs.statSync(f.lockFile).ino;
  const stats = pid => fs.readdirSync(`/proc/${pid}/fd`).map(fd => { try { return fs.statSync(`/proc/${pid}/fd/${fd}`); } catch { return null; } });
  const holders = stats(owner.helperPid);
  assert.ok(holders.some(stat => stat?.isFile() && stat.ino === inode), 'helper holds the validated lock file');
  assert.ok(holders.some(stat => stat?.isDirectory()), 'helper holds the storage directory');
  assert.ok(!stats('self').some(stat => stat?.isFile() && stat.ino === inode), 'owner keeps no descriptor');
  await owner.release();
});

const ownerChild = fileURLToPath(new URL('../test-support/owner-child.mjs', import.meta.url));
test('F3: forced termination of the owner releases the lock even while a descendant lives; descendants never inherit it', async t => {
  const f = setup(t);
  const child = spawn(process.execPath, [ownerChild, f.file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise(resolve => child.stdout.once('data', d => resolve(String(d).trim())));
  const [, helper, descendant] = line.split(' ').map(Number);
  t.after(() => { try { process.kill(descendant, 'SIGKILL'); } catch { /* gone */ } });
  await assert.rejects(acquireOwnership(f.file), e => e.code === 'ownership_conflict');
  child.kill('SIGKILL');
  const next = await eventually(() => acquireOwnership(f.file));
  assert.doesNotThrow(() => process.kill(descendant, 0), 'descendant is still alive');
  const state = pid => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s[s.lastIndexOf(')') + 2]; } catch { return 'gone'; } };
  await eventually(() => assert.ok(['Z', 'gone'].includes(state(helper)), 'helper is gone'));
  await next.release();
});

test('F3: helper termination while the relay is running makes the relay exit fail-closed; restart recovers', async t => {
  const f = await productionFixture(t), relay = startRelay(t, f.configFile);
  assert.deepEqual(await relay.ready, { listening: true });
  const [helper] = childrenOf(relay.child.pid);
  assert.ok(helper, 'relay owns a lock helper');
  process.kill(helper, 'SIGKILL');
  const result = await relay.exit;
  assert.equal(result.code, 1);
  assert.match(relay.stderr(), /ownership lost/);
  const again = startRelay(t, f.configFile); assert.deepEqual(await again.ready, { listening: true });
  again.child.kill('SIGTERM'); await again.exit;
});

test('F3: lock files are never deleted by acquisition, release, stale handling or conflict', async t => {
  const f = setup(t), source = fs.readFileSync(fileURLToPath(new URL('../src/storage-lock.mjs', import.meta.url)), 'utf8');
  assert.ok(!/fs\.(?:unlink|rm|rmdir|rename)(?:Sync)?\(/.test(source), 'storage-lock.mjs never removes or renames the lock file');
  const first = await acquireOwnership(f.file), inode = fs.statSync(f.lockFile).ino;
  await assert.rejects(acquireOwnership(f.file), e => e.code === 'ownership_conflict');
  await first.release();
  await (await acquireOwnership(f.file)).release();
  assert.equal(fs.statSync(f.lockFile).ino, inode);
});

// ================================================================== Finding 4: initialization safety
test('F4: production start never creates a store; explicit initialization does, and refuses over prior evidence', async t => {
  const f = await productionFixture(t);
  for (const name of [f.membershipFile, f.markerFile]) fs.unlinkSync(name);
  const refuse = async code => { const r = startRelay(t, f.configFile), result = await r.ready; assert.equal(result.listening, false); assert.match(r.stderr(), new RegExp(code)); };
  await refuse('not_initialized');
  assert.equal(fs.existsSync(f.membershipFile), false);
  const main = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
  const init = args => new Promise(resolve => { const c = spawn(process.execPath, [main, '--init-membership', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; }); c.once('exit', code => resolve({ code, out, err })); });
  const done = await init([f.bootstrapFile, f.membershipFile]);
  assert.equal(done.code ?? 0, 0); assert.match(done.out, /Membership store ready: [a-f0-9-]{36}/);
  assert.ok(fs.existsSync(f.membershipFile) && fs.existsSync(f.markerFile));
  const relay = startRelay(t, f.configFile); assert.deepEqual(await relay.ready, { listening: true });
  relay.child.kill('SIGTERM'); await relay.exit;
});

test('F4: prior authority evidence blocks initialization (marker, pending or sealed migration evidence, missing marker)', async t => {
  const f = setup(t), ctx = await reopen(t, f); await ctx.release();
  const marker = fs.readFileSync(f.markerFile);
  fs.unlinkSync(f.file);
  await assert.rejects(reopen(t, f), e => e.code === 'membership_missing');                       // marker remains
  fs.unlinkSync(f.markerFile);
  for (const evidence of ['.gumiho-membership.pre-v2.0123456789abcdef.bak', '.gumiho-membership.pre-v2.0123456789abcdef.committed']) {
    fs.writeFileSync(path.join(f.directory, evidence), '{}', { mode: 0o600 });
    await assert.rejects(reopen(t, f), e => e.code === 'membership_missing', evidence);          // even with initialize: true
    fs.unlinkSync(path.join(f.directory, evidence));
  }
  await assert.rejects(reopen(t, f, { initialize: false }), e => e.code === 'not_initialized');
  assert.equal(fs.existsSync(f.file), false);
  fs.writeFileSync(f.markerFile, marker, { mode: 0o600 });
  // Membership present but marker missing / foreign: inconsistent authority is never adopted.
  const fresh = setup(t), made = await reopen(t, fresh); await made.release();
  fs.unlinkSync(fresh.markerFile);
  await assert.rejects(reopen(t, fresh), e => e.code === 'identity_marker_missing');
  assert.equal(fs.existsSync(fresh.markerFile), false, 'the marker is not silently recreated');
});

test('F4: contradictory evidence (intent without its states) is never treated as a fresh store', async t => {
  const f = setup(t), ctx = await reopen(t, f);
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  ctx.authority; void founder; await ctx.release();
  const donor = setup(t), other = await reopen(t, donor);
  assert.throws(() => other.core.replaceCredential(credential(), { replacementToken: credential() }));
  await other.release();
  fs.unlinkSync(f.file);
  fs.writeFileSync(f.intentFile, JSON.stringify({ version: 1, transactionId: ID(77), storeId: ID(78), previous: null,
    next: { revision: '1', digest: 'a'.repeat(64) }, stagedFile: `.gumiho-membership.${ID(77)}.staged` }), { mode: 0o600 });
  await assert.rejects(reopen(t, f), e => ['missing_staged', 'contradictory_evidence'].includes(e.code));
  assert.equal(fs.existsSync(f.file), false);
});

// ================================================================== Finding 5: recovery validation
const record = (n, revision = '1') => ({ id: n.toString(16).padStart(64, '0'), kind: 'JOIN', state: 'RESERVED', teamId: null, memberId: null, revision });
/**
 * Hand-builds an interrupted transaction whose digests are all consistent, then lets recovery judge it.
 * `installed` puts the next state at the authoritative path (replacement happened), otherwise it stays staged.
 */
async function craft(t, { mutateNext, intentPatch = {}, installed, seed } = {}) {
  const f = setup(t), ctx = await reopen(t, f);
  if (seed) { const next = ctx.core.exportState(); seed(next); next.revision = '2'; assert.equal(ctx.authority.commit(next), OUTCOME.COMMITTED); }
  const previous = ctx.authority.state(), previousBytes = fs.readFileSync(f.file);
  await ctx.release();
  const next = structuredClone(previous); next.revision = String(Number(previous.revision) + 1); mutateNext?.(next);
  const nextBytes = Buffer.from(JSON.stringify(next));       // deliberately not via the validated serializer
  const tx = randomUUID(), staged = path.join(f.directory, `.gumiho-membership.${tx}.staged`), prev = path.join(f.directory, `.gumiho-membership.${tx}.previous`);
  fs.writeFileSync(prev, previousBytes, { mode: 0o600 });
  if (installed) fs.writeFileSync(f.file, nextBytes, { mode: 0o600 }); else fs.writeFileSync(staged, nextBytes, { mode: 0o600 });
  fs.writeFileSync(f.intentFile, JSON.stringify({ version: 1, transactionId: tx, storeId: next.storeId,
    previous: { revision: previous.revision, digest: digestBytes(previousBytes) },
    next: { revision: next.revision, digest: digestBytes(nextBytes) }, stagedFile: `.gumiho-membership.${tx}.staged`, ...intentPatch }), { mode: 0o600 });
  return { f, tx };
}
test('F5: a well-formed interrupted transaction still completes (staged and already-installed)', async t => {
  for (const installed of [false, true]) {
    const { f } = await craft(t, { installed, mutateNext: next => { next.provisioning.records.push(record(1, next.revision)); } });
    const ctx = await reopen(t, f);
    assert.equal(ctx.authority.identity().revision, '2');
    assert.ok(!fs.existsSync(f.intentFile));
  }
});
test('F5: a matching digest never bypasses transition validation (staged and already-installed)', async t => {
  const cases = {
    'provisioning record removed within generation': { seed: next => { next.provisioning.records.push(record(1)); }, mutate: next => { next.provisioning.records = []; } },
    'bootstrap authority changed': { mutate: next => { next.bootstrapFingerprint = 'c'.repeat(64); } },
    'generation skipped': { mutate: next => { next.generation = 5; } },
    'store identity changed in content': { mutate: next => { next.storeId = ID(99); } },
    'membership invariant broken (two founders)': { mutate: next => { next.teams = [{ id: ID(1), name: 'T', invites: [], members: [
      { id: ID(2), name: 'A', role: 'FOUNDER', tokenHash: 'a'.repeat(64) }, { id: ID(3), name: 'B', role: 'FOUNDER', tokenHash: 'b'.repeat(64) }] }]; } },
    'schema invalid (extra key)': { mutate: next => { next.extra = true; } }
  };
  for (const installed of [false, true]) for (const [label, c] of Object.entries(cases)) {
    const { f } = await craft(t, { installed, seed: c.seed, mutateNext: c.mutate });
    await assert.rejects(reopen(t, f), e => ['contradictory_evidence', 'invalid_store', 'bootstrap_mismatch'].includes(e.code), `${label} installed=${installed}`);
    assert.ok(fs.existsSync(f.intentFile), `${label}: evidence is preserved, service stays down`);
  }
});
test('F5: intent identity, digest and previous-state evidence must agree', async t => {
  const patches = { 'store identity in intent': { storeId: ID(98) }, 'previous digest': null, 'revision mismatch': { next: { revision: '9', digest: 'a'.repeat(64) } } };
  for (const [label, patch] of Object.entries(patches)) {
    if (patch === null) continue;
    const { f } = await craft(t, { installed: false, intentPatch: patch });
    await assert.rejects(reopen(t, f), e => ['contradictory_evidence', 'corrupt_intent'].includes(e.code), label);
  }
  const { f, tx } = await craft(t, { installed: false });
  fs.unlinkSync(path.join(f.directory, `.gumiho-membership.${tx}.previous`));
  await assert.rejects(reopen(t, f), e => e.code === 'missing_previous');
  const second = await craft(t, { installed: false });
  fs.appendFileSync(path.join(second.f.directory, `.gumiho-membership.${second.tx}.previous`), ' ');
  await assert.rejects(reopen(t, second.f), e => e.code === 'contradictory_evidence');
});

// ================================================================== Finding 6: offline credential handoff
async function rotation(t) {
  const f = await productionFixture(t);
  const output = path.join(f.root, 'private-recovery.json');
  const run = (options, out = output) => rotateMemberOffline(f.configFile, f.owner.memberId, out, 'ROTATE_MEMBER_KEY', options);
  const authenticates = async token => {
    const ctx = await openAuthority(t, { file: f.membershipFile, bootstrapToken: f.bootstrapToken });
    try { ctx.core.session(token); return true; } catch { return false; } finally { await ctx.release(); }
  };
  return { f, output, pending: output + '.pending', run, authenticates };
}
test('F6: the pending handoff is durable before membership commits and removed only on provable NOT_COMMITTED', async t => {
  const r = await rotation(t); let seen;
  await assert.rejects(r.run({ hooks: name => {
    if (name === 'before-intent') { seen = JSON.parse(fs.readFileSync(r.pending, 'utf8')); throw new Error('injected'); }
  } }));
  assert.equal(seen.memberId, r.f.owner.memberId); assert.match(seen.token, /^gl1_/);
  assert.equal(fs.existsSync(r.pending), false); assert.equal(fs.existsSync(r.output), false);
  assert.equal(await r.authenticates(r.f.owner.token), true, 'old credential still authoritative');
});
test('F6: uncertain commit keeps the handoff; restart recovery commits it and re-running reconciles the output', async t => {
  const r = await rotation(t);
  await assert.rejects(r.run({ hooks: name => { if (name === 'before-replace') throw new Error('injected'); } }));
  assert.ok(fs.existsSync(r.pending), 'recovery evidence preserved'); assert.equal(fs.existsSync(r.output), false);
  const token = JSON.parse(fs.readFileSync(r.pending, 'utf8')).token;
  assert.equal(await r.run({}), r.output);                         // recovery forward-completes, then the handoff completes
  assert.equal(fs.existsSync(r.pending), false);
  assert.equal(JSON.parse(fs.readFileSync(r.output, 'utf8')).token, token);
  assert.equal(await r.authenticates(token), true); assert.equal(await r.authenticates(r.f.owner.token), false);
  assert.equal(fs.statSync(r.output).mode & 0o777, 0o600);
});
test('F6: response loss after the commit (before the output rename) is reconciled by re-running', async t => {
  const r = await rotation(t);
  await assert.rejects(r.run({ beforeHandoff: () => { throw new Error('lost after commit'); } }), /lost after commit/);
  assert.ok(fs.existsSync(r.pending)); assert.equal(fs.existsSync(r.output), false);
  const token = JSON.parse(fs.readFileSync(r.pending, 'utf8')).token;
  assert.equal(await authenticatesAfter(t, r, token), true);
  assert.equal(await r.run({}), r.output);
  assert.equal(JSON.parse(fs.readFileSync(r.output, 'utf8')).token, token);
  assert.equal(fs.existsSync(r.pending), false);
});
async function authenticatesAfter(t, r, token) { return r.authenticates(token); }
test('F6: an unreconciled pending file that does not match committed authority is refused and preserved', async t => {
  const r = await rotation(t);
  const stale = JSON.stringify({ memberId: r.f.owner.memberId, token: credential(), warning: 'x' });
  fs.writeFileSync(r.pending, stale, { mode: 0o600 });
  await assert.rejects(r.run({}), /unreconciled recovery handoff/);
  assert.equal(fs.readFileSync(r.pending, 'utf8'), stale);
  assert.equal(await r.authenticates(r.f.owner.token), true);
});
test('F6: SIGKILL between the membership commit and the output rename leaves a reconcilable pending handoff', async t => {
  const r = await rotation(t);
  const script = path.join(r.f.root, 'kill-after-commit.mjs');
  fs.writeFileSync(script, `import { rotateMemberOffline } from ${JSON.stringify(new URL('../src/operator.mjs', import.meta.url).href)};
await rotateMemberOffline(${JSON.stringify(r.f.configFile)}, ${JSON.stringify(r.f.owner.memberId)}, ${JSON.stringify(r.output)}, 'ROTATE_MEMBER_KEY',
  { beforeHandoff: () => process.kill(process.pid, 'SIGKILL') });\n`);
  const result = await new Promise(resolve => spawn(process.execPath, [script], { stdio: 'ignore' }).once('exit', (code, signal) => resolve({ code, signal })));
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(fs.existsSync(r.pending)); assert.equal(fs.existsSync(r.output), false);
  const token = JSON.parse(fs.readFileSync(r.pending, 'utf8')).token;
  assert.equal(await eventually(() => r.run({})), r.output);
  assert.equal(JSON.parse(fs.readFileSync(r.output, 'utf8')).token, token);
  assert.equal(await r.authenticates(token), true);
});

// ================================================================== Finding 2 (second pass): interrupted finalization
const patchFs = (name, decide) => {
  const original = fs[name];
  fs[name] = (...args) => decide(original, ...args);
  return () => { fs[name] = original; };
};
const isDirectoryFd = fd => { try { return fs.fstatSync(fd).isDirectory(); } catch { return false; } };
/** Replaces the Founder's credential; `fault` runs the real commit under an injected failure and returns the classified result. */
async function finalizing(t, fault) {
  const f = setup(t); let arm = null;
  const ctx = await reopen(t, f, { hooks: name => { if (arm) arm(name); } });
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  const next = credential();
  const disarm = fault?.(f, hook => { arm = hook; }) ?? (() => {});
  let result;
  try { result = (() => { try { ctx.core.replaceCredential(founder.token, { replacementToken: next }); return 'COMMITTED'; } catch (e) { return e.code; } })(); }
  finally { disarm(); }
  const disk = { intent: fs.existsSync(f.intentFile), previous: listDir(f.directory).filter(n => n.endsWith('.previous')),
    staged: listDir(f.directory).filter(n => n.endsWith('.staged')), healthy: ctx.core.healthy, state: ctx.authority.health().state };
  await ctx.release();
  return { f, founder, next, result, disk };
}
/** After restart: new credential works, the revoked one does not, no recovery residue remains, and a further restart is a no-op. */
async function assertRecovered(t, { f, founder, next }) {
  for (let restart = 0; restart < 2; restart++) {
    const ctx = await reopen(t, f);
    assert.equal(ctx.core.session(next).self.id, founder.memberId);
    denied(() => ctx.core.session(founder.token), 401, 'unauthorized');
    assert.deepEqual(listDir(f.directory), ['.gumiho-membership.identity.json', '.gumiho-membership.lock', 'private-membership.json']);
    await ctx.release();
  }
}
const failAt = point => (f, set) => { set(name => { if (name === point) throw new Error('injected ' + point); }); };

test('F2: failure before intent removal is uncertain; restart completes with the previous evidence validated', async t => {
  const r = await finalizing(t, failAt('before-finalize'));
  assert.equal(r.result, 'commit_uncertain'); assert.equal(r.disk.healthy, false); assert.equal(r.disk.state, 'UNHEALTHY');
  assert.equal(r.disk.intent, true); assert.equal(r.disk.previous.length, 1);
  await assertRecovered(t, r);
});
test('F2: intent removed, then the real directory fsync fails: uncertain; orphaned previous evidence is validated on restart', async t => {
  const r = await finalizing(t, f => {
    let intentGone = false;
    const restoreUnlink = patchFs('unlinkSync', (original, file, ...rest) => { const out = original(file, ...rest); if (file === f.intentFile) intentGone = true; return out; });
    const restoreSync = patchFs('fsyncSync', (original, fd, ...rest) => { if (intentGone && isDirectoryFd(fd)) { intentGone = false; throw new Error('EIO fsync(directory)'); } return original(fd, ...rest); });
    return () => { restoreUnlink(); restoreSync(); };
  });
  assert.equal(r.result, 'commit_uncertain'); assert.equal(r.disk.healthy, false);
  assert.equal(r.disk.intent, false, 'the intent really was removed'); assert.equal(r.disk.previous.length, 1, 'previous evidence survives the intent');
  await assertRecovered(t, r);
});
test('F2: failure during previous-state evidence cleanup is uncertain, never acknowledged, and recovers', async t => {
  const r = await finalizing(t, f => {
    const restore = patchFs('unlinkSync', (original, file, ...rest) => { if (String(file).endsWith('.previous')) throw new Error('EIO unlink(previous)'); return original(file, ...rest); });
    return restore;
  });
  assert.equal(r.result, 'commit_uncertain'); assert.equal(r.disk.healthy, false);
  assert.equal(r.disk.intent, false); assert.equal(r.disk.previous.length, 1);
  await assertRecovered(t, r);
});
for (const point of ['before-previous-cleanup', 'after-previous-unlink', 'after-intent-unlink']) test(`F2: injected failure at ${point} is uncertain and restart-safe`, async t => {
  const r = await finalizing(t, failAt(point));
  assert.equal(r.result, 'commit_uncertain'); assert.equal(r.disk.healthy, false);
  await assertRecovered(t, r);
});
test('F2: a valid completed transaction leaves no recovery evidence and is acknowledged as committed', async t => {
  const r = await finalizing(t, null);
  assert.equal(r.result, 'COMMITTED'); assert.equal(r.disk.healthy, true);
  assert.deepEqual(r.disk.previous, []); assert.equal(r.disk.intent, false);
  await assertRecovered(t, r);
});
test('F2: SIGKILL between intent removal and directory synchronization / cleanup leaves recoverable, validated evidence', async t => {
  for (const point of ['after-intent-unlink', 'before-previous-cleanup', 'after-previous-unlink']) {
    const f = setup(t);
    const result = await new Promise(resolve => spawn(process.execPath, [new URL('../test-support/crash-child.mjs', import.meta.url).pathname, f.file, f.bootstrapToken, point, 'commit'], { stdio: 'ignore' })
      .once('exit', (code, signal) => resolve({ code, signal })));
    assert.equal(result.signal, 'SIGKILL', point);
    const ctx = await eventually(() => reopen(t, f));
    assert.equal(ctx.core.exportState().teams.length, 1, point);
    assert.deepEqual(listDir(f.directory), ['.gumiho-membership.identity.json', '.gumiho-membership.lock', 'private-membership.json'], point);
    await ctx.release();
  }
});

/** Installed next state + preserved previous evidence + no intent (the interrupted-finalization shape). */
async function orphaned(t) {
  const r = await finalizing(t, failAt('after-intent-unlink'));
  const previousName = r.disk.previous[0], previousFile = path.join(r.f.directory, previousName);
  return { ...r, previousFile, previousBytes: fs.readFileSync(previousFile), currentBytes: fs.readFileSync(r.f.file) };
}
test('F2: contradictory or insufficient previous evidence fails closed and is preserved (never discarded as a stray)', async t => {
  const retarget = (bytes, patch) => { const value = JSON.parse(bytes); patch(value); return Buffer.from(JSON.stringify(value)); };
  const cases = {
    'previous revision does not precede the installed state': (o, v) => retarget(v, s => { s.revision = '7'; }),
    'previous belongs to another store': (o, v) => retarget(v, s => { s.storeId = ID(55); }),
    'previous bound to another bootstrap authority': (o, v) => retarget(v, s => { s.bootstrapFingerprint = 'd'.repeat(64); }),
    'previous is corrupt': () => Buffer.from('{"version":2'),
    'previous drops a provisioning record the installed state kept': (o, v) => retarget(v, s => { s.provisioning.records = [record(1)]; }),
    'previous is a schema v1 file': () => Buffer.from(JSON.stringify({ version: 1, teams: [] }))
  };
  for (const [label, make] of Object.entries(cases)) {
    const o = await orphaned(t);
    let bytes = make(o, o.previousBytes);
    if (label.includes('drops a provisioning')) {          // installed state must contain a record that previous lacks removed -> invert: put record in previous only
      bytes = retarget(o.previousBytes, s => { s.provisioning.records = [record(1)]; });
    }
    fs.writeFileSync(o.previousFile, bytes, { mode: 0o600 });
    await assert.rejects(reopen(t, o.f), e => ['contradictory_evidence', 'invalid_store', 'bootstrap_mismatch'].includes(e.code), label);
    assert.ok(fs.existsSync(o.previousFile), `${label}: evidence preserved`);
    assert.deepEqual(fs.readFileSync(o.f.file), o.currentBytes, `${label}: authority untouched`);
  }
  const missing = await orphaned(t);
  fs.unlinkSync(missing.f.file);
  await assert.rejects(reopen(t, missing.f), e => e.code === 'membership_missing');
  assert.ok(fs.existsSync(missing.previousFile));
  const foreign = await orphaned(t);                       // an intent that does not own the orphaned previous file
  fs.writeFileSync(foreign.f.intentFile, JSON.stringify({ version: 1, transactionId: ID(1), storeId: ID(2), previous: null,
    next: { revision: '1', digest: 'a'.repeat(64) }, stagedFile: `.gumiho-membership.${ID(1)}.staged` }), { mode: 0o600 });
  await assert.rejects(reopen(t, foreign.f), e => ['contradictory_evidence', 'missing_staged'].includes(e.code));
  assert.ok(fs.existsSync(foreign.previousFile));
});
test('F2: previous evidence identical to the current state is residue of a never-installed transaction and is removed', async t => {
  const o = await orphaned(t);
  fs.writeFileSync(o.previousFile, o.currentBytes, { mode: 0o600 });
  const ctx = await reopen(t, o.f);
  assert.equal(ctx.core.session(o.next).self.id, o.founder.memberId);
  assert.ok(!fs.existsSync(o.previousFile));
});
test('F2: repeated restarts and recovery interrupted mid-cleanup converge without losing revocation', async t => {
  const o = await orphaned(t);
  let restore = patchFs('unlinkSync', (original, file, ...rest) => { if (String(file).endsWith('.previous')) throw new Error('EIO during recovery'); return original(file, ...rest); });
  try { await assert.rejects(reopen(t, o.f), /EIO during recovery/); } finally { restore(); }
  assert.ok(fs.existsSync(o.previousFile), 'evidence kept when cleanup is interrupted');
  // interrupted intent recovery as well
  const i = await finalizing(t, failAt('before-finalize'));
  restore = patchFs('unlinkSync', (original, file, ...rest) => { if (String(file) === i.f.intentFile) throw new Error('EIO intent'); return original(file, ...rest); });
  try { await assert.rejects(reopen(t, i.f), /EIO intent/); } finally { restore(); }
  assert.ok(fs.existsSync(i.f.intentFile));
  await assertRecovered(t, o);
  await assertRecovered(t, i);
});
test('F2: the relay refuses to start (no authenticated service) while interrupted-finalization evidence is contradictory', async t => {
  const f = await productionFixture(t);
  const ctx = await openAuthority(t, { file: f.membershipFile, bootstrapToken: f.bootstrapToken, hooks: name => { if (name === 'after-intent-unlink') throw new Error('x'); } });
  assert.throws(() => ctx.core.operatorReplaceCredential(f.owner.memberId, credential()), e => e.code === 'commit_uncertain');
  await ctx.release();
  const previous = fs.readdirSync(f.directory).find(n => n.endsWith('.previous'));
  fs.writeFileSync(path.join(f.directory, previous), '{"version":2', { mode: 0o600 });
  const relay = startRelay(t, f.configFile), result = await relay.ready;
  assert.equal(result.listening, false); assert.equal(result.code, 1);
  assert.match(relay.stderr(), /invalid_store|contradictory_evidence/);
  await assert.rejects(fetch(`http://127.0.0.1:${f.port}/health`));
  assert.ok(fs.existsSync(path.join(f.directory, previous)));
});
