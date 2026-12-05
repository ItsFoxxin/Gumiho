import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RelayCore } from '../src/core.mjs';
import { openAuthority, syntheticBootstrap, tempDir } from '../test-support/authority.mjs';

test('atomic membership save/restore retains identities but not credentials or live telemetry', async t => {
  const directory = tempDir(t), file = path.join(directory, 'private-membership.json');
  const bootstrapToken = syntheticBootstrap();
  const { core, authority, release } = await openAuthority(t, { file, bootstrapToken });
  const owner = core.createTeam(bootstrapToken, { teamName: 'Team', displayName: 'Owner' });
  const invite = core.invite(owner.token);
  const bob = core.join(invite.token, { displayName: 'Bob' });
  core.publish(bob.token, { epoch: core.epoch, sequence: 1,
    context: { serverKey: 'a'.repeat(64), dimension: 'minecraft:overworld' },
    sharing: { locationRoles: ['FOUNDER'], statsRoles: [] }, location: { x: 3, y: 64, z: 7 } });
  const persisted = fs.readFileSync(file, 'utf8');
  assert.ok(!persisted.includes(bob.token));
  assert.ok(!persisted.includes(invite.token));
  assert.ok(!persisted.includes('location'));
  assert.ok(!persisted.includes('serverKey'));
  assert.equal(authority.identity().revision, '4'); // init + createTeam + invite + join
  const restored = new RelayCore({ bootstrapToken, state: authority.state() });
  assert.equal(restored.session(bob.token).self.name, 'Bob');
  assert.equal(restored.snapshot(owner.token).members.every(m => !m.online && m.location === null), true);
  await release();
  // Only the membership file, the immutable lock file and the identity marker remain; no staged/intent files.
  assert.deepEqual(fs.readdirSync(directory).sort(),
    ['.gumiho-membership.identity.json', '.gumiho-membership.lock', 'private-membership.json']);
});
