import fs from 'node:fs';
import path from 'node:path';
import { credential, RelayCore } from './core.mjs';
import { createRelayServer } from './http.mjs';
import { openMembershipAuthority } from './storage.mjs';
import { acquireOwnership } from './storage-lock.mjs';
import { loadBootstrap, loadRelayConfig } from './config.mjs';

async function run({ bootstrapFile, membershipFile, port, publicHosts = [], trustProxy = false, mode = 'development', initialize = false }) {
  const bootstrapToken = loadBootstrap(bootstrapFile);
  // Exclusive storage ownership is acquired before membership authority is read or recovered
  // and is retained for the complete process lifetime.
  const ownership = await acquireOwnership(membershipFile, { purpose: 'relay' });
  let authority;
  try { authority = openMembershipAuthority({ ownership, bootstrapToken, initialize }); }
  catch (failure) { await ownership.release(); throw failure; }
  const core = new RelayCore({ bootstrapToken, state: authority.state(), persist: envelope => authority.commit(envelope) });
  ownership.onLost(() => {
    core.markUnhealthy('ownership_lost');
    console.error('Membership storage ownership lost; terminating fail-closed');
    process.exit(1);
  });
  const server = createRelayServer(core, { allowedHosts: publicHosts, trustProxy });
  server.listen(port, '127.0.0.1', () => console.log(`GUMIHO Link ${mode} relay listening on loopback port ${port}`));
  server.on('error', failure => {
    console.error('Relay listener failed:', failure.code ?? 'unknown'); process.exitCode = 1;
    ownership.release();
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    if (stopping) return; stopping = true;
    server.close(() => { process.exitCode = 0; ownership.release(); }); server.closeAllConnections();
  });
}

function startupFailure(failure) {
  // Never print state, credentials or raw exceptions.
  console.error('Relay startup failed:', failure?.code ?? 'error', '-', failure?.message ?? 'unknown');
  process.exitCode = 1;
}

const args = process.argv.slice(2);
if (args[0] === '--init' && args.length === 2) {
  const target = path.resolve(args[1]);
  fs.writeFileSync(target, JSON.stringify({ bootstrapToken: credential('glb') }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log('Created private bootstrap file. Keep it restricted; never share it with members.');
} else if (args[0] === '--init-membership' && args.length === 3) {
  // Explicit initialization of a brand-new membership store (production start never creates one).
  const [, bootstrapFile, membershipFile] = args;
  await (async () => {
    const ownership = await acquireOwnership(membershipFile, { purpose: 'initialize' });
    try {
      const authority = openMembershipAuthority({ ownership, bootstrapToken: loadBootstrap(bootstrapFile), initialize: true });
      console.log('Membership store ready: ' + authority.identity().storeId);
    } finally { await ownership.release(); }
  })().catch(startupFailure);
} else if (args[0] === '--config' && args.length === 2) {
  const config = loadRelayConfig(args[1]);
  await run({ ...config, mode: 'production' }).catch(startupFailure);
} else if (args.length === 2 || args.length === 3) {
  const [bootstrapFile, stateFile, portText = '8791'] = args;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use a port from 1024 to 65535');
  await run({ bootstrapFile, membershipFile: stateFile, port, mode: 'development', initialize: true }).catch(startupFailure);
} else {
  console.log('Initialize: node src/main.mjs --init private-bootstrap.json');
  console.log('Run locally: node src/main.mjs private-bootstrap.json private-membership.json [8791]');
  console.log('Initialize store (once): node src/main.mjs --init-membership private-bootstrap.json private-membership.json');
  console.log('Run service: node src/main.mjs --config /etc/gumiho-link/relay.json');
  console.log('The Node listener is always loopback-only; use an HTTPS reverse proxy for remote clients.');
  process.exitCode = 1;
}
