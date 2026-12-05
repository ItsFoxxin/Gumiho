import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
const sha256 = value => createHash('sha256').update(value).digest('hex');
function syncDirectory(directory) {
  const handle = fs.openSync(directory, 'r');
  try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
}
async function owned(configFile, purpose, hooks) {
  const config = loadRelayConfig(configFile), bootstrapToken = loadBootstrap(config.bootstrapFile);
  const ownership = await acquireOwnership(config.membershipFile, { purpose });
  try {
    const authority = openMembershipAuthority({ ownership, bootstrapToken, hooks });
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
/**
 * Offline credential replacement with a bounded, durable handoff (full recoverable procedure is RH-06):
 * 1. the replacement is written to `<output>.pending` and fsynced, with its directory, BEFORE membership commits;
 * 2. membership commits through the shared authority;
 * 3. the pending file is renamed to the output and its directory synced.
 * The pending file is deleted only when the outcome is provably NOT_COMMITTED. After any other outcome it is kept,
 * and re-running the same command reconciles it: when its credential matches committed authority the handoff
 * is completed; otherwise the command refuses and leaves the evidence untouched.
 * `options.hooks` / `options.beforeHandoff` are test-only fault injection.
 */
export async function rotateMemberOffline(configFile, memberId, outputFile, confirmation, options = {}) {
  if (confirmation !== 'ROTATE_MEMBER_KEY' || !/^[a-f0-9-]{36}$/.test(memberId)) throw new Error('Exact recovery confirmation required');
  const { config, ownership, core } = await owned(configFile, 'operator-rotate', options.hooks);
  try {
    // Kernel-backed ownership above is the authority; the network probe is only a secondary diagnostic.
    await requireStopped(config.port);
    const target = path.resolve(outputFile), pending = target + '.pending', directory = path.dirname(target);
    const member = core.exportState().teams.flatMap(team => team.members).find(candidate => candidate.id === memberId);
    if (!member) throw new Error('Member not found');
    if (fs.existsSync(pending)) {
      let handoff;
      try { handoff = JSON.parse(fs.readFileSync(pending, 'utf8')); } catch { handoff = null; }
      if (handoff?.memberId === memberId && typeof handoff.token === 'string' && sha256(handoff.token) === member.tokenHash) {
        if (fs.existsSync(target)) throw new Error('Recovery output already exists');
        fs.renameSync(pending, target); syncDirectory(directory);   // committed earlier: complete the handoff
        return target;
      }
      throw new Error('An unreconciled recovery handoff exists and does not match committed authority; keep it as evidence and resolve it manually');
    }
    if (fs.existsSync(target)) throw new Error('Recovery output already exists');
    const token = credential();
    const handle = fs.openSync(pending, 'wx', 0o600);
    try {
      fs.writeFileSync(handle, JSON.stringify({ memberId, token,
        warning: 'Private one-time recovery handoff. Delete this file after the member saves the key.' }, null, 2));
      fs.fsyncSync(handle);
    } finally { fs.closeSync(handle); }
    syncDirectory(directory);
    try { core.operatorReplaceCredential(memberId, token); }
    catch (failure) {
      // Only a provable NOT_COMMITTED outcome voids the handoff; otherwise it may hold the committed credential.
      if (core.healthy) { fs.unlinkSync(pending); syncDirectory(directory); }
      throw failure;
    }
    options.beforeHandoff?.();
    fs.renameSync(pending, target); syncDirectory(directory);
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
