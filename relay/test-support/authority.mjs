// Shared helpers for relay tests (not auto-discovered: lives outside test/).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RelayCore, credential } from '../src/core.mjs';
import { openMembershipAuthority } from '../src/storage.mjs';
import { acquireOwnership } from '../src/storage-lock.mjs';

export function tempDir(t, prefix = 'gumiho-link-test-') {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Acquire ownership, recover/open authority and build a RelayCore wired to it. */
export async function openAuthority(t, { file, bootstrapToken, hooks, clock, initialize = true } = {}) {
  const ownership = await acquireOwnership(file, { purpose: 'test' });
  let released = false;
  const release = async () => { if (!released) { released = true; await ownership.release(); } };
  t.after(release);
  let authority;
  try { authority = openMembershipAuthority({ ownership, bootstrapToken, hooks, clock, initialize }); }
  catch (failure) { await release(); throw failure; }
  const core = new RelayCore({ bootstrapToken, clock, state: authority.state(),
    persist: envelope => authority.commit(envelope) });
  return { ownership, authority, core, release };
}

export const syntheticBootstrap = () => credential('glb');

import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { membershipPathsFor } from './paths.mjs';

export const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});

/** A production-style directory: bootstrap, one committed team, relay.json. Ownership is released on return. */
export async function productionFixture(t) {
  const root = tempDir(t, 'gumiho-link-prod-');
  const bootstrapFile = path.join(root, 'private-bootstrap.json'), membershipFile = path.join(root, 'private-membership.json');
  const bootstrapToken = syntheticBootstrap();
  fs.writeFileSync(bootstrapFile, JSON.stringify({ bootstrapToken }), { mode: 0o600 });
  const { core, release } = await openAuthority(t, { file: membershipFile, bootstrapToken });
  const owner = core.createTeam(bootstrapToken, { teamName: 'Foxes', displayName: 'Owner' });
  await release();
  const port = await freePort(), configFile = path.join(root, 'relay.json');
  fs.writeFileSync(configFile, JSON.stringify({ bootstrapFile, membershipFile, port, publicHosts: [], trustProxy: false }), { mode: 0o600 });
  return { root, bootstrapFile, membershipFile, bootstrapToken, owner, port, configFile, ...membershipPathsFor(membershipFile) };
}

const mainFile = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
/** Starts the real production entrypoint. Resolves once listening, or with the exit result if it fails. */
export function startRelay(t, configFile) {
  const child = spawn(process.execPath, [mainFile, '--config', configFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '', exited = null;
  child.stderr.on('data', data => { stderr += data; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exited = { code, signal }; resolve(exited); }));
  t.after(() => { if (!exited) child.kill('SIGKILL'); });
  const ready = new Promise(resolve => {
    child.stdout.on('data', data => { if (String(data).includes('relay listening')) resolve({ listening: true }); });
    exit.then(result => resolve({ listening: false, ...result }));
  });
  return { child, ready, exit, stderr: () => stderr };
}

export async function eventually(check, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await check(); } catch (failure) {
      if (Date.now() > deadline) throw failure;
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
}

/** Direct children of a process (Linux /proc scan). */
export function childrenOf(pid) {
  const found = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const text = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      if (Number(text.slice(text.lastIndexOf(')') + 4).split(' ')[0]) === pid) found.push(Number(name));
    } catch { /* process vanished */ }
  }
  return found;
}
