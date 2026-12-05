import test from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CAPABILITIES, RESERVED_CAPABILITIES, RelayCore, credential } from '../src/core.mjs';
import { createRelayServer } from '../src/http.mjs';
import { openMembershipAuthority } from '../src/storage.mjs';
import { acquireOwnership } from '../src/storage-lock.mjs';
import { openAuthority, syntheticBootstrap, tempDir } from '../test-support/authority.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
async function service(t, { durable = false, persist, hooks } = {}) {
  const bootstrapToken = syntheticBootstrap(), sockets = new Set();
  let core, authority, file, directory;
  if (durable) {
    directory = tempDir(t); file = path.join(directory, 'private-membership.json');
    ({ core, authority } = await openAuthority(t, { file, bootstrapToken, hooks }));
  } else core = new RelayCore({ bootstrapToken, persist });
  const server = createRelayServer(core);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const call = async (route, { method = 'GET', token, body, raw, headers = {} } = {}) => {
    const response = await fetch(url + route, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await response.json() };
  };
  return { core, authority, file, directory, call, bootstrapToken, sockets };
}
const replace = (s, token, replacementToken) => s.call('/v1/me/token/replace', { method: 'POST', token, body: { replacementToken } });
const lowEntropy = 'gl1_' + 'A'.repeat(43);

test('credential replacement: committed hash, old credential dead, exactly one active credential, no plaintext stored', async t => {
  const s = await service(t, { durable: true }), owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  const bob = s.core.join(s.core.invite(owner.token).token, { displayName: 'Bob' });
  const revisionBefore = s.authority.identity().revision, next = credential();
  const answer = await replace(s, bob.token, next);
  assert.equal(answer.status, 200); assert.deepEqual(answer.body, { ok: true });
  assert.equal(Number(s.authority.identity().revision), Number(revisionBefore) + 1);
  assert.equal((await s.call('/v1/session', { token: bob.token })).status, 401);
  const session = await s.call('/v1/session', { token: next });
  assert.equal(session.status, 200);
  assert.equal(session.body.self.id, bob.memberId); assert.equal(session.body.team.id, owner.teamId);
  const stored = fs.readFileSync(s.file, 'utf8'), parsed = JSON.parse(stored);
  assert.ok(!stored.includes(next) && !stored.includes(bob.token));
  const hashes = parsed.teams[0].members.map(m => m.tokenHash);
  assert.ok(hashes.includes(sha256(next))); assert.ok(!hashes.includes(sha256(bob.token)));
  assert.equal(new Set(hashes).size, hashes.length);
  // The same replacement cannot be replayed with the dead credential.
  assert.equal((await replace(s, bob.token, credential())).status, 401);
  // And the member can replace again with the new credential.
  assert.equal((await replace(s, next, credential())).status, 200);
});

test('credential replacement validates authority, transport, shape, format, entropy and collisions', async t => {
  const s = await service(t), owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  const bob = s.core.join(s.core.invite(owner.token).token, { displayName: 'Bob' });
  const before = JSON.stringify(s.core.exportState());
  assert.equal((await s.call('/v1/me/token/replace', { method: 'POST', body: { replacementToken: credential() } })).status, 401);
  assert.equal((await replace(s, credential(), credential())).status, 401);
  assert.equal((await replace(s, s.bootstrapToken, credential())).status, 401);
  assert.equal((await replace(s, 'gli_' + 'A'.repeat(43), credential())).status, 401);
  assert.equal((await s.call('/v1/me/token/replace', { method: 'POST', token: bob.token, raw: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await s.call('/v1/me/token/replace', { method: 'POST', token: bob.token, raw: 'nope' })).status, 400);
  for (const body of [{}, { replacementToken: credential(), extra: 1 }, [], null])
    assert.equal((await s.call('/v1/me/token/replace', { method: 'POST', token: bob.token, body })).status, 400);
  // 'B' has non-zero trailing bits in the 43rd base64url character, so this spelling is not canonical.
  const nonCanonical = credential().slice(0, -1) + 'B';
  for (const bad of [lowEntropy, 'gl1_short', credential('glb'), credential('gli'), 'x'.repeat(47), 12, null, credential() + 'A', nonCanonical])
    assert.equal((await replace(s, bob.token, bad)).body.error, 'invalid_replacement', String(bad));
  assert.equal(JSON.stringify(s.core.exportState()), before);
  assert.equal((await s.call('/v1/session', { token: bob.token })).status, 200);
});

test('credential replacement rejects hash collisions with the current or another member without changing state', async t => {
  const s = await service(t), owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  const bob = s.core.join(s.core.invite(owner.token).token, { displayName: 'Bob' });
  const before = JSON.stringify(s.core.exportState());
  for (const attempt of [replace(s, bob.token, bob.token), replace(s, bob.token, owner.token), replace(s, owner.token, bob.token)]) {
    const result = await attempt; assert.equal(result.status, 409); assert.equal(result.body.error, 'credential_collision');
  }
  assert.equal(JSON.stringify(s.core.exportState()), before);
  assert.equal((await s.call('/v1/session', { token: bob.token })).status, 200);
  assert.equal((await s.call('/v1/session', { token: owner.token })).status, 200);
});

test('failed persistence does not replace the credential (NOT_COMMITTED) and keeps the old one usable', async t => {
  let fail = false;
  const s = await service(t, { persist: () => { if (fail) throw new Error('disk full'); } });
  const owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' }), next = credential();
  fail = true;
  const failed = await replace(s, owner.token, next);
  assert.equal(failed.status, 503); assert.equal(failed.body.error, 'storage_unavailable');
  assert.equal((await s.call('/v1/session', { token: owner.token })).status, 200);
  assert.equal((await s.call('/v1/session', { token: next })).status, 401);
  fail = false;
  assert.equal((await replace(s, owner.token, next)).status, 200);
});

test('response failure after committed authority: replacement is committed and discoverable by reconciliation', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json'), bootstrapToken = syntheticBootstrap();
  const ownership = await acquireOwnership(file); t.after(() => ownership.release());
  const authority = openMembershipAuthority({ ownership, bootstrapToken, initialize: true }), sockets = new Set();
  let cut = false;
  // Drop every client connection right after the transaction commits and before the response is written.
  const core = new RelayCore({ bootstrapToken, state: authority.state(), persist: envelope => {
    const outcome = authority.commit(envelope);
    if (cut) for (const socket of sockets) socket.destroy();
    return outcome;
  } });
  const server = createRelayServer(core);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const owner = core.createTeam(bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' }), next = credential();
  const revision = Number(authority.identity().revision);
  cut = true;
  await assert.rejects(fetch(url + '/v1/me/token/replace', { method: 'POST', signal: AbortSignal.timeout(3000),
    headers: { Authorization: 'Bearer ' + owner.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ replacementToken: next }) }));
  cut = false;
  assert.equal(Number(authority.identity().revision), revision + 1, 'authority committed although the client never saw ok');
  // Client-side reconciliation: B authenticates and exposes member and team identity; A is dead.
  const probe = token => fetch(url + '/v1/session', { headers: { Authorization: 'Bearer ' + token } });
  const session = await probe(next);
  assert.equal(session.status, 200);
  const body = await session.json();
  assert.equal(body.self.id, owner.memberId); assert.equal(body.team.id, owner.teamId);
  assert.equal((await probe(owner.token)).status, 401);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(next));
});

test('capabilities: credential-replace-v1 only; provisioning capabilities stay reserved and un-advertised', async t => {
  const s = await service(t), owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  assert.deepEqual([...CAPABILITIES], ['credential-replace-v1']);
  assert.deepEqual([...RESERVED_CAPABILITIES], ['recoverable-join-v1', 'recoverable-founder-v1']);
  const health = await s.call('/health'), session = await s.call('/v1/session', { token: owner.token });
  for (const body of [health.body, session.body]) {
    assert.deepEqual(body.capabilities, ['credential-replace-v1']);
    assert.equal(body.protocol, 1);
    assert.equal(body.authority.storeId, s.core.authority.storeId);
    assert.equal(body.authority.generation, 1);
  }
  assert.equal(health.body.ok, true); assert.equal(health.body.authority.state, 'HEALTHY');
  assert.equal(session.body.authority.revision, s.core.authority.revision);
  assert.equal(health.body.authority.revision, undefined, 'unauthenticated health does not expose the revision');
  // No placeholder provisioning endpoints.
  for (const route of ['/v1/join/recoverable', '/v1/teams/recoverable', '/v1/invites/recoverable'])
    assert.equal((await s.call(route, { method: 'POST', token: owner.token, body: {} })).status, 404);
});

test('legacy mutations are rejected before any mutation: 409 for valid authority, 401 for invalid', async t => {
  const s = await service(t, { durable: true }), owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  const invite = s.core.invite(owner.token), identity = () => JSON.stringify(s.authority.identity()), snapshot = () => fs.readFileSync(s.file, 'utf8');
  const before = { identity: identity(), file: snapshot() };
  const upgrade = result => { assert.equal(result.status, 409); assert.equal(result.body.error, 'credential_upgrade_required'); };
  upgrade(await s.call('/v1/me/token', { method: 'POST', token: owner.token, body: {} }));
  upgrade(await s.call('/v1/me/token', { method: 'POST', token: owner.token, body: { anything: 1 } }));
  upgrade(await s.call('/v1/join', { method: 'POST', token: invite.token, body: { displayName: 'Bob' } }));
  upgrade(await s.call('/v1/teams', { method: 'POST', token: s.bootstrapToken, body: { teamName: 'New', displayName: 'Founder' } }));
  assert.deepEqual({ identity: identity(), file: snapshot() }, before);   // nothing persisted, no revision consumed
  assert.equal((await s.call('/v1/session', { token: owner.token })).status, 200);
  assert.equal(s.core.exportState().teams.length, 1);
  assert.ok(s.core.join(invite.token, { displayName: 'Bob' }), 'invitation was not consumed');
  const unauthorized = result => { assert.equal(result.status, 401); assert.equal(result.body.error, 'unauthorized'); };
  const body = { displayName: 'X', teamName: 'X' };
  unauthorized(await s.call('/v1/me/token', { method: 'POST', body: {} }));
  unauthorized(await s.call('/v1/me/token', { method: 'POST', token: credential(), body: {} }));
  unauthorized(await s.call('/v1/me/token', { method: 'POST', token: s.bootstrapToken, body: {} }));
  unauthorized(await s.call('/v1/join', { method: 'POST', token: credential('gli'), body }));
  unauthorized(await s.call('/v1/join', { method: 'POST', token: owner.token, body }));
  unauthorized(await s.call('/v1/join', { method: 'POST', token: invite.token, body }));   // consumed above
  unauthorized(await s.call('/v1/teams', { method: 'POST', token: credential('glb'), body }));
  unauthorized(await s.call('/v1/teams', { method: 'POST', token: owner.token, body }));
  unauthorized(await s.call('/v1/teams', { method: 'POST', body }));
  // Transport restrictions still apply first.
  assert.equal((await s.call('/v1/teams', { method: 'POST', token: s.bootstrapToken, raw: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await s.call('/v1/join', { method: 'POST', token: invite.token, raw: 'not-json' })).status, 400);
});

test('uncertain authority: HTTP returns 503 commit_uncertain everywhere and health reports unhealthy', async t => {
  let arm = false;
  const s = await service(t, { durable: true, hooks: name => { if (arm && name === 'before-replace') throw new Error('injected'); } });
  const owner = s.core.createTeam(s.bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  const bob = s.core.join(s.core.invite(owner.token).token, { displayName: 'Bob' });
  const epoch = (await s.call('/v1/session', { token: bob.token })).body.epoch;
  assert.equal((await s.call('/v1/me/status', { method: 'PUT', token: bob.token, body: { epoch, sequence: 1,
    context: { serverKey: 'a'.repeat(64), dimension: 'minecraft:overworld' },
    sharing: { locationRoles: ['FOUNDER'], statsRoles: [] }, location: { x: 1, y: 2, z: 3 } } })).status, 200);
  arm = true;
  const next = credential();
  const result = await replace(s, bob.token, next);
  assert.equal(result.status, 503); assert.equal(result.body.error, 'commit_uncertain');
  for (const token of [bob.token, next, owner.token]) {
    assert.deepEqual((await s.call('/v1/session', { token })).body, { error: 'commit_uncertain' });
    assert.equal((await s.call('/v1/snapshot', { token })).status, 503);
  }
  assert.equal((await s.call('/v1/invites', { method: 'POST', token: owner.token, body: {} })).status, 503);
  assert.equal((await s.call('/v1/teams', { method: 'POST', token: s.bootstrapToken, body: {} })).status, 503);
  assert.equal((await s.call('/v1/session')).status, 503);
  const health = await s.call('/health');
  assert.equal(health.status, 503); assert.equal(health.body.ok, false); assert.equal(health.body.authority.state, 'UNHEALTHY');
  assert.equal(health.body.error, 'commit_uncertain');
});
