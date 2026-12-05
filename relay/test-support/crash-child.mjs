// Child process for forced-termination fault injection: SIGKILLs itself at a named commit point.
// Usage: node crash-child.mjs <membershipFile> <bootstrapToken> <point> <commit|migrate>
import { RelayCore } from '../src/core.mjs';
import { openMembershipAuthority } from '../src/storage.mjs';
import { acquireOwnership } from '../src/storage-lock.mjs';
const [file, bootstrapToken, point, mode] = process.argv.slice(2);
const ownership = await acquireOwnership(file, { purpose: 'crash-test' });
let armed = mode === 'migrate';
const hooks = name => { if (armed && name === point) process.kill(process.pid, 'SIGKILL'); };
const authority = openMembershipAuthority({ ownership, bootstrapToken, hooks, initialize: true });
armed = true;
if (mode === 'commit') {
  const core = new RelayCore({ bootstrapToken, state: authority.state(), persist: envelope => authority.commit(envelope) });
  core.createTeam(bootstrapToken, { teamName: 'Crash', displayName: 'Crasher' });
}
process.stdout.write('survived\n');
await ownership.release();
