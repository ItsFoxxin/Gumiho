import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { RelayCore, RelayError, credential } from '../src/core.mjs';
import { checkRestore, createBackup } from '../src/backup.mjs';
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

test('F1: managed restore gate refuses schema v1 and older-revision backups, accepts only non-older same-store backups', async t => {
  const f = await productionFixture(t);
  const backups = path.join(f.root, 'backups'); fs.mkdirSync(backups, { mode: 0o700 });
  const older = await createBackup(f.configFile, backups);
  const ctx = await openAuthority(t, { file: f.membershipFile, bootstrapToken: f.bootstrapToken });
  ctx.core.operatorReplaceCredential(f.owner.memberId, credential());        // revision advances; older backup is now historical
  await ctx.release();
  let result = await checkRestore(f.configFile, older);
  assert.equal(result.restorable, false); assert.match(result.reasons.join(), /older than committed authority/);
  await new Promise(resolve => setTimeout(resolve, 5));
  const current = await createBackup(f.configFile, backups);
  assert.equal((await checkRestore(f.configFile, current)).restorable, true);
  // Schema v1 backup (as produced by baseline builds) is never restorable over a hardened store.
  const v1Dir = path.join(backups, 'v1'); fs.mkdirSync(v1Dir, { mode: 0o700 });
  const v1 = { version: 1, teams: [] }; void v1;
  const manifest = JSON.parse(fs.readFileSync(path.join(current, 'manifest.json'), 'utf8'));
  fs.copyFileSync(path.join(current, 'private-bootstrap.json'), path.join(v1Dir, 'private-bootstrap.json')); fs.chmodSync(path.join(v1Dir, 'private-bootstrap.json'), 0o600);
  const v1Membership = { version: 1, teams: JSON.parse(fs.readFileSync(path.join(current, 'private-membership.json'), 'utf8')).teams.map(team => ({ ...team, invites: [] })) };
  const v1Bytes = Buffer.from(JSON.stringify(v1Membership));
  fs.writeFileSync(path.join(v1Dir, 'private-membership.json'), v1Bytes, { mode: 0o600 });
  fs.writeFileSync(path.join(v1Dir, 'manifest.json'), JSON.stringify({ protocol: 1, createdAt: manifest.createdAt, bootstrap: manifest.bootstrap,
    membership: { file: 'private-membership.json', sha256: sha256(v1Bytes) } }), { mode: 0o600 });
  result = await checkRestore(f.configFile, v1Dir);
  assert.equal(result.restorable, false); assert.match(result.reasons.join(), /schema v1/);
  // And the gate cannot be used while the relay owns the store.
  const relay = startRelay(t, f.configFile); assert.deepEqual(await relay.ready, { listening: true });
  assert.equal((await checkRestore(f.configFile, current)).restorable, false);
  relay.child.kill('SIGTERM'); await relay.exit;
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
