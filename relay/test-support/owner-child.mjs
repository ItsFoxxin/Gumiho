// Child: acquires ownership, spawns a long-lived descendant that must NOT inherit the lock, then waits.
// Usage: node owner-child.mjs <membershipFile>
import { spawn } from 'node:child_process';
import { acquireOwnership } from '../src/storage-lock.mjs';
const ownership = await acquireOwnership(process.argv[2], { purpose: 'owner-child' });
const descendant = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
process.stdout.write(`READY ${ownership.helperPid} ${descendant.pid}\n`);
setInterval(() => {}, 1000);
