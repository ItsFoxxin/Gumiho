import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * Managed exclusive ownership of the membership storage directory (Linux, local filesystem).
 *
 * Node has no flock binding, so the kernel lock is held by a tiny helper process: `sh` inherits the
 * exact validated lock-file descriptor (and the storage directory descriptor) and runs util-linux
 * `flock --exclusive --nonblock <fd>` on them, then reads stdin until EOF. The owner closes its own
 * copies of both descriptors, so only the helper holds the lock. It is released by the kernel when the
 * helper exits, and the helper exits when its stdin pipe closes, which happens on graceful
 * release, on authority-owner crash or on SIGKILL (the pipe's write end belongs to the owner).
 * The lock file itself is never deleted, renamed or replaced during ordinary operation.
 */
export const LOCK_FILENAME = '.gumiho-membership.lock';
const FLOCK_CANDIDATES = ['/usr/bin/flock', '/bin/flock'];
const CONFLICT = 75;
// fd 3 = the exact validated lock file, fd 4 = the storage directory (defense in depth against lock-file
// replacement). Both are locked through inherited descriptors, never by re-opening a path.
const HELPER_SCRIPT = '"$0" --exclusive --nonblock --conflict-exit-code 75 3 || exit $?; ' +
  '"$0" --exclusive --nonblock --conflict-exit-code 75 4 || exit $?; ' +
  'printf "LOCKED\\n"; while IFS= read -r _line; do :; done';

export class OwnershipError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const brand = new WeakSet();
/** Storage APIs accept only ownership objects created here. */
export const isOwnership = value => typeof value === 'object' && value !== null && brand.has(value);

/** Opens (creating if needed) and validates the exact lock file; returns the descriptor and its identity. */
function openLockFile(directory) {
  const lockFile = path.join(directory, LOCK_FILENAME);
  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
  let handle;
  try { handle = fs.openSync(lockFile, flags, 0o600); }
  catch (failure) { throw new OwnershipError('lock_file_unusable', 'Cannot open membership lock file: ' + (failure.code ?? 'error')); }
  try {
    // Root-run operator tooling must not create a lock file the unprivileged service user cannot open.
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const owner = fs.statSync(directory); fs.fchownSync(handle, owner.uid, owner.gid);
    }
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
      throw new OwnershipError('lock_file_unusable', 'Membership lock file must be a private regular file');
    const named = fs.lstatSync(lockFile);
    if (named.isSymbolicLink() || named.dev !== stat.dev || named.ino !== stat.ino)
      throw new OwnershipError('lock_file_unusable', 'Membership lock file changed while opening');
    return { lockFile, handle, dev: stat.dev, ino: stat.ino };
  } catch (failure) { fs.closeSync(handle); throw failure; }
}
/** Zombie helpers have already released their descriptors, so /proc state (not kill -0) decides liveness. */
function processRunning(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = text.slice(text.lastIndexOf(')') + 2, text.lastIndexOf(')') + 3);
    return state !== 'Z' && state !== 'X';
  } catch { return false; }
}

/**
 * Acquire exclusive ownership before reading or mutating membership authority.
 * @param {string} membershipFile configured membership path (its directory is the storage directory)
 * @param {{purpose?: string, timeoutMs?: number}} options
 */
export async function acquireOwnership(membershipFile, { purpose = 'relay', timeoutMs = 5000 } = {}) {
  if (process.platform !== 'linux')
    throw new OwnershipError('unsupported_platform', 'Exclusive membership storage ownership requires Linux');
  const resolved = path.resolve(membershipFile);
  let directory;
  try { directory = fs.realpathSync(path.dirname(resolved)); }
  catch { throw new OwnershipError('lock_file_unusable', 'Membership storage directory does not exist'); }
  if (!fs.statSync(directory).isDirectory()) throw new OwnershipError('lock_file_unusable', 'Invalid storage directory');
  const flock = FLOCK_CANDIDATES.find(candidate => fs.existsSync(candidate));
  if (!flock) throw new OwnershipError('flock_missing', 'util-linux flock(1) is required for membership storage ownership');
  const directoryStat = fs.statSync(directory);
  const { lockFile, handle: lockHandle, dev, ino } = openLockFile(directory);
  let directoryHandle, child;
  try {
    directoryHandle = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    child = spawn('/bin/sh', ['-c', HELPER_SCRIPT, flock],
      { stdio: ['pipe', 'pipe', 'pipe', lockHandle, directoryHandle], env: {} });
  } finally {
    // The helper alone holds the open file descriptions; the owner keeps none, so the lock cannot
    // outlive the helper and a dead helper is always observable as lost ownership.
    fs.closeSync(lockHandle);
    if (directoryHandle !== undefined) fs.closeSync(directoryHandle);
  }
  let held = false, releasing = false, exited = false, stderr = '';
  const lostListeners = new Set();
  const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }));
  child.stderr.on('data', chunk => { if (stderr.length < 512) stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new OwnershipError('acquire_timeout', 'Timed out acquiring membership ownership')); }, timeoutMs);
    child.once('error', failure => { clearTimeout(timer); reject(new OwnershipError('flock_failed', 'Cannot run flock: ' + (failure.code ?? 'error'))); });
    child.stdout.once('data', chunk => {
      clearTimeout(timer);
      if (String(chunk).startsWith('LOCKED')) { held = true; resolve(); }
      else reject(new OwnershipError('flock_failed', 'Unexpected flock helper output'));
    });
    exitPromise.then(({ code }) => {
      clearTimeout(timer);
      if (held) return;
      reject(code === CONFLICT
        ? new OwnershipError('ownership_conflict', 'Membership storage is owned by another process')
        : new OwnershipError('flock_failed', 'flock helper failed (' + code + ')' + (stderr ? ': ' + stderr.trim() : '')));
    });
  }).catch(failure => { child.kill('SIGKILL'); throw failure; });

  // The validated descriptor, not a re-resolved path, is what the kernel locked; confirm the path still names it.
  const named = fs.lstatSync(lockFile);
  if (named.isSymbolicLink() || named.dev !== dev || named.ino !== ino) {
    child.kill('SIGKILL'); await exitPromise;
    throw new OwnershipError('lock_file_unusable', 'Membership lock file was replaced during acquisition');
  }
  child.unref(); child.stdin.unref?.(); child.stdout.unref?.(); child.stderr.unref?.();
  const ownership = {
    purpose, directory, lockFile, membershipFile: path.join(directory, path.basename(resolved)),
    /** Helper process id (diagnostics and tests only). */
    get helperPid() { return child.pid; },
    get held() { return held && !exited; },
    onLost(listener) { lostListeners.add(listener); },
    /** Throws unless the kernel lock is demonstrably still ours and the lock file is the original inode. */
    assertHeld() {
      if (!held || exited || !processRunning(child.pid))
        throw new OwnershipError('ownership_lost', 'Membership storage ownership was lost');
      let stat, dir;
      try { stat = fs.lstatSync(lockFile); dir = fs.lstatSync(directory); }
      catch { throw new OwnershipError('ownership_lost', 'Membership lock file or directory disappeared'); }
      if (stat.isSymbolicLink() || stat.dev !== dev || stat.ino !== ino || stat.nlink !== 1)
        throw new OwnershipError('ownership_lost', 'Membership lock file was replaced');
      if (dir.dev !== directoryStat.dev || dir.ino !== directoryStat.ino)
        throw new OwnershipError('ownership_lost', 'Membership storage directory was replaced');
    },
    async release() {
      if (!held) return;
      held = false; releasing = true;
      // The helper is unref'd while owning; re-ref so the event loop stays alive until the kernel lock is gone.
      child.ref(); child.stdin.ref?.(); child.stdout.ref?.(); child.stderr.ref?.();
      child.stdin.end();
      await exitPromise;
    }
  };
  brand.add(ownership);
  exitPromise.then(() => {
    if (releasing) return;
    held = false;
    for (const listener of lostListeners) { try { listener(); } catch { /* listeners must not throw */ } }
  });
  ownership.assertHeld();
  return Object.freeze(ownership);
}
