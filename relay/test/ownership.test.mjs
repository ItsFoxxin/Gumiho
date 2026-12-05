import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createBackup } from '../src/backup.mjs';
import { healthcheck } from '../src/healthcheck.mjs';
import { listMembers, rotateMemberOffline } from '../src/operator.mjs';
import { OUTCOME, openMembershipAuthority } from '../src/storage.mjs';
import { LOCK_FILENAME, OwnershipError, acquireOwnership, isOwnership } from '../src/storage-lock.mjs';
import { eventually, openAuthority, productionFixture, startRelay, syntheticBootstrap, tempDir } from '../test-support/authority.mjs';

const conflict = e => e instanceof OwnershipError && e.code === 'ownership_conflict';
const processAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('concurrent acquisition: exactly one owner, the rest see ownership_conflict', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => acquireOwnership(file)));
  const winners = results.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  for (const r of results.filter(r => r.status === 'rejected')) assert.ok(conflict(r.reason));
  const owner = winners[0].value;
  assert.ok(isOwnership(owner)); assert.equal(owner.held, true);
  await owner.release();
  assert.equal(owner.held, false);
  const next = await acquireOwnership(file); await next.release();
});

test('lock file is stable: created private, never deleted or replaced by acquire/release cycles', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  const lockFile = path.join(directory, LOCK_FILENAME);
  const first = await acquireOwnership(file);
  const inode = fs.statSync(lockFile).ino;
  assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600);
  assert.equal(first.lockFile, lockFile);
  await first.release();
  for (let i = 0; i < 3; i++) { const again = await acquireOwnership(file); await again.release(); }
  assert.equal(fs.statSync(lockFile).ino, inode);
});

test('stale lock filename from a dead owner does not block acquisition', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  fs.writeFileSync(path.join(directory, LOCK_FILENAME), 'left behind by a crash', { mode: 0o600 });
  const owner = await acquireOwnership(file); assert.equal(owner.held, true); await owner.release();
});

test('unsafe lock files are refused (symlink, group-readable, hard link)', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  const lockFile = path.join(directory, LOCK_FILENAME), elsewhere = path.join(directory, 'elsewhere');
  fs.writeFileSync(elsewhere, '', { mode: 0o600 });
  fs.symlinkSync(elsewhere, lockFile);
  await assert.rejects(acquireOwnership(file), e => e.code === 'lock_file_unusable');
  fs.unlinkSync(lockFile);
  fs.writeFileSync(lockFile, '', { mode: 0o600 }); fs.chmodSync(lockFile, 0o644);
  await assert.rejects(acquireOwnership(file), e => e.code === 'lock_file_unusable');
  fs.chmodSync(lockFile, 0o600); fs.linkSync(lockFile, path.join(directory, 'alias'));
  await assert.rejects(acquireOwnership(file), e => e.code === 'lock_file_unusable');
});

test('descriptor lifetime: helper holds the kernel lock until release and is gone afterwards', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  const owner = await acquireOwnership(file), pid = owner.helperPid;
  assert.ok(processAlive(pid));
  await assert.rejects(acquireOwnership(file), conflict);
  await owner.release();
  assert.equal(processAlive(pid), false);
  const next = await acquireOwnership(file); await next.release();
});

test('losing the lock holder is detected: ownership reports lost and commits refuse before any write', async t => {
  const f = { directory: tempDir(t) }; f.file = path.join(f.directory, 'private-membership.json');
  const bootstrapToken = syntheticBootstrap();
  const ctx = await openAuthority(t, { file: f.file, bootstrapToken });
  let lost = 0; ctx.ownership.onLost(() => { lost++; });
  process.kill(ctx.ownership.helperPid, 'SIGKILL');
  await eventually(() => assert.equal(lost, 1));
  assert.equal(ctx.ownership.held, false);
  assert.throws(() => ctx.ownership.assertHeld(), e => e.code === 'ownership_lost');
  const next = ctx.core.exportState(); next.revision = '2';
  assert.equal(ctx.authority.commit(next), OUTCOME.NOT_COMMITTED);
});

test('replacing or removing the lock file during operation is detected and refuses commits', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  const ctx = await openAuthority(t, { file, bootstrapToken: syntheticBootstrap() });
  const lockFile = path.join(directory, LOCK_FILENAME);
  fs.unlinkSync(lockFile);
  assert.throws(() => ctx.ownership.assertHeld(), e => e.code === 'ownership_lost');
  fs.writeFileSync(lockFile, '', { mode: 0o600 });                // a different inode now sits at the lock path
  const next = ctx.core.exportState(); next.revision = '2';
  assert.equal(ctx.authority.commit(next), OUTCOME.NOT_COMMITTED);
});

test('managed entrypoints: relay, operator, backup and a second relay exclude each other', async t => {
  const f = await productionFixture(t);
  const relay = startRelay(t, f.configFile);
  assert.deepEqual(await relay.ready, { listening: true });
  const health = await healthcheck(f.configFile);
  assert.equal(health.authority.state, 'HEALTHY');
  // Offline operator while the relay runs.
  await assert.rejects(rotateMemberOffline(f.configFile, f.owner.memberId, path.join(f.root, 'out.json'), 'ROTATE_MEMBER_KEY'), conflict);
  await assert.rejects(listMembers(f.configFile), conflict);
  const backups = path.join(f.root, 'backups'); fs.mkdirSync(backups, { mode: 0o700 });
  await assert.rejects(createBackup(f.configFile, backups), conflict);
  assert.equal(fs.existsSync(path.join(f.root, 'out.json')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'out.json.pending')), false);
  // Second relay on the same storage (different port) cannot start.
  const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8')); config.port = f.port + 1;
  const second = path.join(f.root, 'second.json'); fs.writeFileSync(second, JSON.stringify(config), { mode: 0o600 });
  const other = startRelay(t, second), result = await other.ready;
  assert.equal(result.listening, false); assert.equal(result.code, 1);
  assert.match(other.stderr(), /ownership_conflict/);
  // Graceful shutdown releases ownership.
  relay.child.kill('SIGTERM');
  assert.deepEqual({ code: (await relay.exit).code }, { code: 0 });
  const members = await eventually(() => listMembers(f.configFile));
  assert.equal(members[0].role, 'FOUNDER');
});

test('forced termination of the relay releases the kernel lock; the next owner recovers', async t => {
  const f = await productionFixture(t);
  const relay = startRelay(t, f.configFile);
  assert.deepEqual(await relay.ready, { listening: true });
  relay.child.kill('SIGKILL');
  assert.equal((await relay.exit).signal, 'SIGKILL');
  const members = await eventually(() => listMembers(f.configFile));
  assert.equal(members.length, 1);
  const again = startRelay(t, f.configFile);                       // stale lock file is simply re-locked
  assert.deepEqual(await again.ready, { listening: true });
  again.child.kill('SIGTERM'); await again.exit;
});

test('relay startup recovers an interrupted transaction before opening the listener', async t => {
  const f = await productionFixture(t);
  const bootstrapToken = f.bootstrapToken;
  const ctx = await openAuthority(t, { file: f.membershipFile, bootstrapToken, hooks: name => { if (name === 'before-replace' && armed) throw new Error('x'); } });
  var armed = true;
  const replacement = 'gl1_' + Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 3)).toString('base64url');
  assert.throws(() => ctx.core.replaceCredential(f.owner.token, { replacementToken: replacement }), e => e.code === 'commit_uncertain');
  await ctx.release();
  assert.ok(fs.existsSync(f.intentFile));
  const relay = startRelay(t, f.configFile);
  assert.deepEqual(await relay.ready, { listening: true });
  assert.equal(fs.existsSync(f.intentFile), false);
  const response = await fetch(`http://127.0.0.1:${f.port}/v1/session`, { headers: { Authorization: 'Bearer ' + replacement } });
  assert.equal(response.status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${f.port}/v1/session`, { headers: { Authorization: 'Bearer ' + f.owner.token } })).status, 401);
  relay.child.kill('SIGTERM'); await relay.exit;
});

test('relay refuses to start on corrupt evidence or missing state instead of serving empty authority', async t => {
  const f = await productionFixture(t);
  fs.unlinkSync(f.membershipFile);
  const relay = startRelay(t, f.configFile), result = await relay.ready;
  assert.equal(result.listening, false); assert.equal(result.code, 1);
  assert.match(relay.stderr(), /membership_missing/);
  assert.equal(fs.existsSync(f.membershipFile), false);
});

test('root-run tooling creates authority files owned by the storage directory owner', { skip: process.getuid?.() !== 0 }, async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  fs.chownSync(directory, 65534, 65534);
  const ctx = await openAuthority(t, { file, bootstrapToken: syntheticBootstrap() });
  for (const name of [LOCK_FILENAME, 'private-membership.json', '.gumiho-membership.identity.json']) {
    const stat = fs.statSync(path.join(directory, name));
    assert.deepEqual([stat.uid, stat.gid], [65534, 65534], name);
  }
  await ctx.release();
});
