import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RelayCore, RelayError, credential } from '../src/core.mjs';
import { OUTCOME, openMembershipAuthority, parseMembershipBytes } from '../src/storage.mjs';
import { acquireOwnership } from '../src/storage-lock.mjs';
import {
  MAX_PROVISIONING_RECORDS, MAX_STORE_BYTES, SchemaError, bootstrapFingerprint, digestBytes, isCanonicalRevision,
  newEnvelope, serializeMembership, validateEnvelope, validateTransition
} from '../src/membership-schema.mjs';
import { eventually, openAuthority, syntheticBootstrap, tempDir } from '../test-support/authority.mjs';
import { membershipPathsFor } from '../test-support/paths.mjs';

const ID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const record = n => ({ id: n.toString(16).padStart(64, '0'), kind: 'JOIN', state: 'RESERVED', teamId: null, memberId: null, revision: '1' });
const denied = (action, status, code) => assert.throws(action, e => e instanceof RelayError && e.status === status && (!code || e.code === code));
const rejects = (action, code) => assert.throws(action, e => e.code === code);
const setup = t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  return { directory, file, bootstrapToken: syntheticBootstrap(), ...membershipPathsFor(file) };
};
const listDir = directory => fs.readdirSync(directory).sort();
/** A schema v1 file exactly as the baseline relay wrote it. */
function writeV1(f, { withInvite = true } = {}) {
  const hash = n => String(n).repeat(64).slice(0, 64);
  const v1 = { version: 1, teams: [{ id: ID(1), name: 'Foxes',
    members: [{ id: ID(2), name: 'Founder', role: 'FOUNDER', tokenHash: hash(1) },
      { id: ID(3), name: 'Officer', role: 'OFFICER', tokenHash: hash(2) },
      { id: ID(4), name: 'Member', role: 'MEMBER', tokenHash: hash(3) }],
    invites: withInvite ? [{ id: ID(5), tokenHash: hash(4), issuerId: ID(3), expiresAt: Date.now() + 600000 }] : [] }] };
  fs.writeFileSync(f.file, JSON.stringify(v1), { mode: 0o600 });
  return v1;
}

// ------------------------------------------------------------------ schema v2
test('schema v2: strict envelope, canonical decimal revision, deterministic serialization', () => {
  const token = syntheticBootstrap(), envelope = newEnvelope({ bootstrapToken: token, storeId: ID(9) });
  assert.deepEqual(Object.keys(envelope), ['version', 'storeId', 'generation', 'revision', 'bootstrapFingerprint', 'provisioning', 'teams']);
  assert.equal(envelope.bootstrapFingerprint, bootstrapFingerprint(token));
  assert.ok(!envelope.bootstrapFingerprint.includes(token));
  const a = serializeMembership(envelope), b = serializeMembership(structuredClone(envelope));
  assert.equal(digestBytes(a), digestBytes(b));
  for (const good of ['0', '1', '42', '9223372036854775807']) assert.equal(isCanonicalRevision(good), true);
  for (const bad of ['', '01', '-1', '+1', '1.0', ' 1', '1 ', 1, null, '9223372036854775808', '1e3', '0x1'])
    assert.equal(isCanonicalRevision(bad), false, String(bad));
  const mutations = [e => { e.version = 3; }, e => { e.storeId = 'nope'; }, e => { e.generation = 0; }, e => { e.generation = 1.5; },
    e => { e.revision = 5; }, e => { e.revision = '007'; }, e => { e.bootstrapFingerprint = 'abc'; },
    e => { e.extra = 1; }, e => { delete e.provisioning; }, e => { e.provisioning.extra = []; }, e => { e.teams = {}; },
    e => { e.provisioning.records.push({ ...record(1), extra: 1 }); }, e => { e.provisioning.records.push({ ...record(1), kind: 'OTHER' }); },
    e => { e.provisioning.records.push(record(1), record(1)); }];
  for (const mutate of mutations) {
    const copy = structuredClone(envelope); mutate(copy);
    assert.throws(() => validateEnvelope(copy), SchemaError);
  }
});

test('schema v2: provisioning capacity is 2048 per generation and the 2 MiB store limit holds', () => {
  const envelope = newEnvelope({ bootstrapToken: syntheticBootstrap(), storeId: ID(9) });
  envelope.provisioning.records = Array.from({ length: MAX_PROVISIONING_RECORDS }, (_, i) => record(i));
  assert.ok(serializeMembership(envelope).length < MAX_STORE_BYTES / 2);
  envelope.provisioning.records.push(record(MAX_PROVISIONING_RECORDS));
  assert.throws(() => serializeMembership(envelope), SchemaError);
  const huge = newEnvelope({ bootstrapToken: syntheticBootstrap(), storeId: ID(9),
    teams: [{ id: ID(1), name: 'x'.repeat(MAX_STORE_BYTES), members: [], invites: [] }] });
  assert.throws(() => serializeMembership(huge), /storage limit/);
});

test('schema v2: transitions keep identity, advance revision by one and never drop replay records in a generation', () => {
  const token = syntheticBootstrap(), base = newEnvelope({ bootstrapToken: token, storeId: ID(9) });
  base.provisioning.records = [record(1)];
  const next = patch => { const copy = structuredClone(base); copy.revision = '2'; patch?.(copy); return copy; };
  assert.ok(validateTransition(base, next()));
  assert.ok(validateTransition(base, next(e => e.provisioning.records.push(record(2)))));
  for (const patch of [e => { e.revision = '3'; }, e => { e.revision = '1'; }, e => { e.storeId = ID(8); },
    e => { e.bootstrapFingerprint = 'a'.repeat(64); }, e => { e.provisioning.records = []; }, e => { e.generation = 3; },
    e => { e.generation = 0; }])
    assert.throws(() => validateTransition(base, next(patch)), SchemaError);
  // Future generation advancement: +1 is the only legal jump and may reset the records.
  assert.ok(validateTransition(base, next(e => { e.generation = 2; e.provisioning.records = []; })));
});

// ------------------------------------------------------------------ initialization and migration
test('legitimate first initialization creates identity; later unexpected loss fails closed', async t => {
  const f = setup(t);
  const first = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });
  const identity = first.authority.identity();
  assert.equal(identity.generation, 1); assert.equal(identity.revision, '1');
  assert.ok(fs.existsSync(f.markerFile));
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  await first.release();
  const again = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });
  assert.equal(again.authority.identity().storeId, identity.storeId);
  await again.release();
  fs.unlinkSync(f.file); // unexpected data loss
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'membership_missing');
  assert.equal(fs.existsSync(f.file), false, 'must not silently re-initialize an empty store');
});

test('wrong bootstrap authority, foreign identity, unsupported schema and loose permissions fail closed', async t => {
  const f = setup(t);
  const first = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });
  const storeId = first.authority.identity().storeId; await first.release();
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: credential('glb') }), e => e.code === 'bootstrap_mismatch');
  fs.writeFileSync(f.markerFile, JSON.stringify({ version: 1, storeId: ID(7) }), { mode: 0o600 });
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'store_identity_mismatch');
  fs.writeFileSync(f.markerFile, JSON.stringify({ version: 1, storeId }), { mode: 0o600 });
  const original = fs.readFileSync(f.file);
  fs.chmodSync(f.file, 0o644);
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'invalid_file');
  fs.chmodSync(f.file, 0o600);
  fs.writeFileSync(f.file, JSON.stringify({ ...JSON.parse(original), version: 3 }), { mode: 0o600 });
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'unsupported_schema');
  fs.writeFileSync(f.file, '{not json', { mode: 0o600 });
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'invalid_store');
});

test('migration v1 -> v2 preserves identities, roles and credential hashes and invalidates invitations', async t => {
  const f = setup(t), v1 = writeV1(f);
  const v1Bytes = fs.readFileSync(f.file);
  const { authority, core, release } = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });
  const state = authority.state();
  assert.equal(state.version, 2); assert.equal(state.revision, '1'); assert.equal(state.generation, 1);
  assert.equal(state.bootstrapFingerprint, bootstrapFingerprint(f.bootstrapToken));
  assert.deepEqual(state.provisioning, { records: [] });
  assert.deepEqual(state.teams[0].members, v1.teams[0].members);
  assert.equal(state.teams[0].id, v1.teams[0].id); assert.equal(state.teams[0].name, 'Foxes');
  assert.deepEqual(state.teams[0].invites, []);
  assert.equal(core.exportState().teams[0].invites.length, 0);
  // Pre-migration copy for rollback, identical to the v1 bytes.
  const backups = listDir(f.directory).filter(n => n.includes('.pre-v2.'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.directory, backups[0])), v1Bytes);
  assert.equal(fs.statSync(path.join(f.directory, backups[0])).mode & 0o777, 0o600);
  assert.ok(!listDir(f.directory).some(n => n.endsWith('.staged') || n.endsWith('.intent.json')));
  await release();
  // Idempotent: reopening a migrated store does not migrate again or change identity.
  const second = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });
  assert.equal(second.authority.identity().storeId, state.storeId); assert.equal(second.authority.identity().revision, '1');
});

test('a schema v1 file found in a store that already migrated is refused (unsafe downgrade/restore)', async t => {
  const f = setup(t), v1 = writeV1(f);
  const first = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }); await first.release();
  fs.writeFileSync(f.file, JSON.stringify(v1), { mode: 0o600 });
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'unsafe_downgrade');
});

test('invalid schema v1 content aborts migration without touching the file', async t => {
  const f = setup(t), v1 = writeV1(f);
  v1.teams[0].members[1].role = 'FOUNDER';
  fs.writeFileSync(f.file, JSON.stringify(v1), { mode: 0o600 });
  const before = fs.readFileSync(f.file);
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken }), e => e.code === 'invalid_store');
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(fs.existsSync(f.markerFile), false);
});

// ------------------------------------------------------------------ persistence outcomes and fault injection
const PRE_INTENT = ['before-stage-sync', 'before-intent'];
const POST_INTENT = ['before-intent-sync', 'after-intent', 'before-replace', 'after-replace', 'before-finalize', 'after-intent-unlink', 'before-previous-cleanup', 'after-previous-unlink'];
const failingAt = point => name => { if (name === point) throw new Error('injected ' + point); };
async function armed(t, f) {
  let point = null;
  const ctx = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken, hooks: name => { if (name === point) throw new Error('injected ' + name); } });
  return { ...ctx, arm: name => { point = name; } };
}

for (const point of PRE_INTENT) test(`fault before durable intent (${point}): NOT_COMMITTED, rolled back, no residue`, async t => {
  const f = setup(t), ctx = await armed(t, f), before = fs.readFileSync(f.file);
  ctx.arm(point);
  denied(() => ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'D' }), 503, 'storage_unavailable');
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(listDir(f.directory), ['.gumiho-membership.identity.json', '.gumiho-membership.lock', 'private-membership.json']);
  assert.equal(ctx.core.exportState().teams.length, 0);
  assert.equal(ctx.core.healthy, true);
  assert.equal(ctx.authority.health().state, 'HEALTHY');
  ctx.arm(null);
  ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'D' }); // authority keeps working
  assert.equal(ctx.authority.identity().revision, '2');
});

for (const point of POST_INTENT) test(`fault after durable intent (${point}): COMMIT_UNCERTAIN, fail closed, restart forward-completes`, async t => {
  const f = setup(t), ctx = await armed(t, f);
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  const bob = ctx.core.join(ctx.core.invite(founder.token).token, { displayName: 'Bob' });
  ctx.core.publish(bob.token, { epoch: ctx.core.epoch, sequence: 1, context: { serverKey: 'a'.repeat(64), dimension: 'minecraft:overworld' },
    sharing: { locationRoles: ['FOUNDER'], statsRoles: [] }, location: { x: 1, y: 2, z: 3 } });
  const replacement = credential();
  ctx.arm(point);
  denied(() => ctx.core.replaceCredential(bob.token, { replacementToken: replacement }), 503, 'commit_uncertain');
  // Never restore old in-memory authority: both the old and the proposed credential are unusable now.
  assert.equal(ctx.core.healthy, false);
  assert.equal(ctx.authority.health().state, 'UNHEALTHY');
  denied(() => ctx.core.session(bob.token), 503, 'commit_uncertain');
  denied(() => ctx.core.session(replacement), 503, 'commit_uncertain');
  denied(() => ctx.core.snapshot(founder.token), 503, 'commit_uncertain');
  denied(() => ctx.core.createTeam(f.bootstrapToken, { teamName: 'U', displayName: 'U' }), 503, 'commit_uncertain');
  assert.deepEqual(ctx.core.exportState().teams, []);        // transient sessions/publications and credentials cleared
  assert.equal(ctx.authority.commit(ctx.core.exportState()), OUTCOME.COMMIT_UNCERTAIN);
  await ctx.release();
  // Restart: recovery completes the interrupted transaction before authenticated service opens.
  const restarted = await openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });
  assert.equal(restarted.core.session(replacement).self.id, bob.memberId);
  denied(() => restarted.core.session(bob.token), 401);
  assert.equal(restarted.core.snapshot(replacement).members.find(m => m.id === bob.memberId).online, false);
  assert.ok(!listDir(f.directory).some(n => n.endsWith('.staged') || n.endsWith('.intent.json')));
});

test('classified outcomes are returned by the shared transaction, never thrown', async t => {
  const f = setup(t), ctx = await armed(t, f), next = ctx.core.exportState();
  next.revision = '2';
  assert.equal(ctx.authority.commit(next), OUTCOME.COMMITTED);
  const stale = ctx.core.exportState(); stale.revision = '2'; // not previous + 1
  assert.equal(ctx.authority.commit(stale), OUTCOME.NOT_COMMITTED);
  const bad = structuredClone(next); bad.revision = '3'; bad.provisioning.records = Array.from({ length: 2049 }, (_, i) => record(i));
  assert.equal(ctx.authority.commit(bad), OUTCOME.NOT_COMMITTED);
  assert.equal(ctx.authority.identity().revision, '2');
});

test('transaction intent holds digests and identity but no plaintext credentials', async t => {
  const f = setup(t), ctx = await armed(t, f);
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  const invite = ctx.core.invite(founder.token), replacement = credential();
  ctx.arm('before-replace');
  denied(() => ctx.core.replaceCredential(founder.token, { replacementToken: replacement }), 503, 'commit_uncertain');
  const intent = fs.readFileSync(f.intentFile, 'utf8'), parsed = JSON.parse(intent);
  assert.deepEqual(Object.keys(parsed), ['version', 'transactionId', 'storeId', 'previous', 'next', 'stagedFile']);
  assert.equal(parsed.storeId, ctx.authority.identity().storeId);
  assert.equal(parsed.previous.revision, '3'); assert.equal(parsed.next.revision, '4');
  assert.equal(parsed.previous.digest, ctx.authority.digest());
  for (const secret of [founder.token, invite.token, replacement, f.bootstrapToken]) {
    assert.ok(!intent.includes(secret));
    for (const name of listDir(f.directory).filter(n => !n.endsWith('.lock')))
      assert.ok(!fs.readFileSync(path.join(f.directory, name), 'utf8').includes(secret), name);
  }
  assert.equal(fs.statSync(f.intentFile).mode & 0o777, 0o600);
  assert.equal(digestBytes(fs.readFileSync(path.join(f.directory, parsed.stagedFile))), parsed.next.digest);
});

// ------------------------------------------------------------------ restart with corrupt / contradictory evidence
async function interruptedTransaction(t, f) {
  const ctx = await armed(t, f);
  const founder = ctx.core.createTeam(f.bootstrapToken, { teamName: 'T', displayName: 'Founder' });
  ctx.arm('before-replace');
  denied(() => ctx.core.replaceCredential(founder.token, { replacementToken: credential() }), 503, 'commit_uncertain');
  await ctx.release();
  const intent = JSON.parse(fs.readFileSync(f.intentFile, 'utf8'));
  return { founder, intent, staged: path.join(f.directory, intent.stagedFile) };
}
const reopen = (t, f) => openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken });

test('restart with corrupt, contradictory or incomplete transaction evidence fails closed', async t => {
  const cases = [
    ['corrupt_intent', (f, i) => fs.writeFileSync(f.intentFile, '{"version":1', { mode: 0o600 })],
    ['corrupt_intent', (f, i) => fs.writeFileSync(f.intentFile, JSON.stringify({ ...i, extra: true }), { mode: 0o600 })],
    ['corrupt_intent', (f, i) => fs.writeFileSync(f.intentFile, JSON.stringify({ ...i, stagedFile: '../escape' }), { mode: 0o600 })],
    ['corrupt_intent', (f, i) => fs.writeFileSync(f.intentFile, JSON.stringify({ ...i, next: { ...i.next, digest: 'xyz' } }), { mode: 0o600 })],
    ['contradictory_evidence', (f, i) => fs.writeFileSync(f.intentFile, JSON.stringify({ ...i, next: { ...i.next, revision: '9' } }), { mode: 0o600 })],
    ['contradictory_evidence', (f, i) => fs.writeFileSync(f.intentFile, JSON.stringify({ ...i, previous: { ...i.previous, digest: 'e'.repeat(64) },
      next: { ...i.next, digest: 'd'.repeat(64) } }), { mode: 0o600 })],
    ['contradictory_evidence', (f, i, s) => fs.appendFileSync(s, ' ')],
    ['contradictory_evidence', (f, i) => fs.appendFileSync(f.file, ' ')],
    ['missing_staged', (f, i, s) => fs.unlinkSync(s)],
    ['invalid_file', (f, i, s) => fs.chmodSync(s, 0o644)],
    ['contradictory_evidence', (f, i, s) => { fs.unlinkSync(f.file); fs.unlinkSync(s); fs.writeFileSync(f.intentFile, JSON.stringify({ ...i, previous: null, next: { ...i.next, revision: '1' } }), { mode: 0o600 }); }]
  ];
  for (const [code, tamper] of cases) {
    const f = setup(t), { intent, staged } = await interruptedTransaction(t, f);
    tamper(f, intent, staged);
    await assert.rejects(reopen(t, f), e => e.code === code, `expected ${code}`);
  }
});

// ------------------------------------------------------------------ interrupted schema migration (IC-05)
for (const point of [...PRE_INTENT, ...POST_INTENT]) test(`interrupted schema migration at ${point} never loses authority`, async t => {
  const f = setup(t), v1 = writeV1(f);
  await assert.rejects(openAuthority(t, { file: f.file, bootstrapToken: f.bootstrapToken, hooks: failingAt(point) }),
    e => e.code === 'migration_failed');
  const recovered = await reopen(t, f);
  const state = recovered.authority.state();
  assert.equal(state.version, 2);
  assert.deepEqual(state.teams[0].members, v1.teams[0].members);
  assert.deepEqual(state.teams[0].invites, []);
  assert.equal(state.revision, '1');
  assert.ok(!listDir(f.directory).some(n => n.endsWith('.staged') || n.endsWith('.intent.json') || n.endsWith('.intent-tmp')));
  assert.equal(fs.readdirSync(f.directory).filter(n => n.includes('.pre-v2.')).length, 1);
});

// ------------------------------------------------------------------ forced termination at every commit point
const childFile = fileURLToPath(new URL('../test-support/crash-child.mjs', import.meta.url));
const runChild = (f, point, mode) => new Promise(resolve => {
  const child = spawn(process.execPath, [childFile, f.file, f.bootstrapToken, point, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; });
  child.once('exit', (code, signal) => resolve({ code, signal, out }));
});
for (const point of [...PRE_INTENT, ...POST_INTENT]) test(`SIGKILL at ${point}: kernel lock released, recovery before authority use`, async t => {
  const f = setup(t);
  const result = await runChild(f, point, 'commit');
  assert.equal(result.signal, 'SIGKILL'); assert.equal(result.out, '');
  const recovered = await eventually(() => reopen(t, f)); // lock release is asynchronous after the kill
  const teams = recovered.core.exportState().teams;
  assert.equal(teams.length, PRE_INTENT.includes(point) ? 0 : 1, 'state is exactly the old or the new authority');
  assert.equal(recovered.authority.identity().revision, PRE_INTENT.includes(point) ? '1' : '2');
  assert.ok(!listDir(f.directory).some(n => n.endsWith('.staged') || n.endsWith('.intent.json')));
});
for (const point of [...PRE_INTENT, ...POST_INTENT]) test(`SIGKILL during v1 migration at ${point} preserves membership`, async t => {
  const f = setup(t), v1 = writeV1(f);
  const result = await runChild(f, point, 'migrate');
  assert.equal(result.signal, 'SIGKILL');
  const recovered = await eventually(() => reopen(t, f));
  assert.deepEqual(recovered.authority.state().teams[0].members, v1.teams[0].members);
  assert.equal(recovered.authority.state().version, 2);
});

test('stray staged and temporary files without an intent are cleaned and never become authority', async t => {
  const f = setup(t), first = await reopen(t, f); await first.release();
  const stray = path.join(f.directory, `.gumiho-membership.${ID(1)}.staged`);
  fs.writeFileSync(stray, 'garbage', { mode: 0o600 });
  const second = await reopen(t, f);
  assert.equal(fs.existsSync(stray), false);
  assert.equal(second.authority.identity().revision, '1');
});

test('storage authority refuses to operate without live managed ownership', async t => {
  const f = setup(t), bootstrapToken = f.bootstrapToken;
  assert.throws(() => openMembershipAuthority({ ownership: {}, bootstrapToken }), e => e.code === 'ownership_required');
  assert.throws(() => openMembershipAuthority({ ownership: { held: true, assertHeld() {}, directory: f.directory, membershipFile: f.file }, bootstrapToken }),
    e => e.code === 'ownership_required');
  const ownership = await acquireOwnership(f.file); await ownership.release();
  assert.throws(() => openMembershipAuthority({ ownership, bootstrapToken }), e => e.code === 'ownership_lost');
  assert.throws(() => parseMembershipBytes(Buffer.from('{"version":9}'), { bootstrapToken }), e => e.code === 'unsupported_schema');
});
