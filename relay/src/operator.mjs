import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credential, RelayCore } from './core.mjs';
import { loadBootstrap, loadRelayConfig } from './config.mjs';
import { openMembershipAuthority } from './storage.mjs';
import { acquireOwnership } from './storage-lock.mjs';

async function requireStopped(port) {
  await new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: 500 }, response => {
      response.resume(); reject(new Error('Stop gumiho-link.service before offline recovery'));
    });
    request.on('timeout', () => request.destroy());
    request.on('error', failure => failure.code === 'ECONNREFUSED' || failure.code === 'ECONNRESET' ? resolve() : reject(failure));
  });
}
/** Acquires exclusive ownership, recovers authority, and builds a core over it. Caller must release. */
async function owned(configFile, purpose) {
  const config = loadRelayConfig(configFile), bootstrapToken = loadBootstrap(config.bootstrapFile);
  const ownership = await acquireOwnership(config.membershipFile, { purpose });
  try {
    const authority = openMembershipAuthority({ ownership, bootstrapToken });
    const core = new RelayCore({ bootstrapToken, state: authority.state(), persist: envelope => authority.commit(envelope) });
    return { config, ownership, authority, core };
  } catch (failure) { await ownership.release(); throw failure; }
}
export async function listMembers(configFile) {
  const { ownership, core } = await owned(configFile, 'operator-list');
  try {
    return core.exportState().teams.flatMap(team => team.members.map(member => ({ teamId: team.id, team: team.name,
      memberId: member.id, name: member.name, role: member.role })));
  } finally { await ownership.release(); }
}
export async function rotateMemberOffline(configFile, memberId, outputFile, confirmation) {
  if (confirmation !== 'ROTATE_MEMBER_KEY' || !/^[a-f0-9-]{36}$/.test(memberId)) throw new Error('Exact recovery confirmation required');
  const { config, ownership, core } = await owned(configFile, 'operator-rotate');
  try {
    // Kernel-backed ownership above is the authority; the network probe is only a secondary diagnostic.
    await requireStopped(config.port);
    const token = credential(), target = path.resolve(outputFile), pending = target + '.pending';
    if (fs.existsSync(target)) throw new Error('Recovery output already exists');
    if (!core.exportState().teams.some(team => team.members.some(member => member.id === memberId)))
      throw new Error('Member not found');
    fs.writeFileSync(pending, JSON.stringify({ memberId, token,
      warning: 'Private one-time recovery handoff. Delete this file after the member saves the key.' }, null, 2),
      { flag: 'wx', mode: 0o600 });
    try { core.operatorReplaceCredential(memberId, token); }
    catch (failure) {
      // NOT_COMMITTED: the old credential is still authoritative, so the handoff is void.
      // COMMIT_UNCERTAIN: the handoff file may hold the committed credential; keep it for restart recovery.
      if (core.healthy) fs.unlinkSync(pending);
      throw failure;
    }
    fs.renameSync(pending, target);
    return target;
  } finally { await ownership.release(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, configFile, memberId, outputFile, confirmation] = process.argv.slice(2);
  if (command === 'list' && configFile && !memberId) console.table(await listMembers(configFile));
  else if (command === 'rotate-member' && configFile && memberId && outputFile)
    console.log('Replacement key written without printing it: ' + await rotateMemberOffline(configFile, memberId, outputFile, confirmation));
  else throw new Error('Usage: operator.mjs list <config> | rotate-member <config> <member-id> <output-file> ROTATE_MEMBER_KEY');
}
