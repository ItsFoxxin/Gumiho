import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadBootstrap, loadRelayConfig } from './config.mjs';
import { assessRestore, openMembershipAuthority, readMembershipFile } from './storage.mjs';
import { acquireOwnership } from './storage-lock.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const privateWrite = (filename, value) => fs.writeFileSync(filename, value, { flag: 'wx', mode: 0o600 });
const directory = filename => {
  const stat = fs.lstatSync(filename);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Backup destination must be a real directory');
};

export function verifyBackup(backupDirectory) {
  const root = path.resolve(backupDirectory); directory(root);
  const manifestFile = path.join(root, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (!manifest || Object.keys(manifest).sort().join(',') !== 'bootstrap,createdAt,membership,protocol' ||
      manifest.protocol !== 1 || manifest.bootstrap?.file !== 'private-bootstrap.json' ||
      !/^[a-f0-9]{64}$/.test(manifest.bootstrap?.sha256 ?? '')) throw new Error('Invalid backup manifest');
  const bootstrapFile = path.join(root, manifest.bootstrap.file), bootstrapBytes = fs.readFileSync(bootstrapFile);
  if (sha256(bootstrapBytes) !== manifest.bootstrap.sha256) throw new Error('Bootstrap backup hash mismatch');
  const bootstrapToken = loadBootstrap(bootstrapFile);
  let parsed = null;
  if (manifest.membership !== null) {
    // Legacy (schema v1) manifests carry {file, sha256}; schema v2 manifests add authority metadata.
    const keys = Object.keys(manifest.membership).sort().join(',');
    const extended = keys === 'file,generation,revision,schema,sha256,storeId';
    if ((keys !== 'file,sha256' && !extended) ||
        manifest.membership.file !== 'private-membership.json' || !/^[a-f0-9]{64}$/.test(manifest.membership.sha256))
      throw new Error('Invalid membership backup manifest');
    const membershipFile = path.join(root, manifest.membership.file), bytes = fs.readFileSync(membershipFile);
    if (sha256(bytes) !== manifest.membership.sha256) throw new Error('Membership backup hash mismatch');
    parsed = readMembershipFile(membershipFile, { bootstrapToken });
    if (extended && (parsed.schema !== manifest.membership.schema || (parsed.schema === 2 &&
        (parsed.envelope.storeId !== manifest.membership.storeId || parsed.envelope.revision !== manifest.membership.revision ||
         parsed.envelope.generation !== manifest.membership.generation))))
      throw new Error('Membership backup authority metadata mismatch');
  }
  return Object.freeze({ root, createdAt: manifest.createdAt, hasMembership: parsed !== null,
    schema: parsed?.schema ?? null, authority: parsed?.schema === 2 ? { storeId: parsed.envelope.storeId,
      generation: parsed.envelope.generation, revision: parsed.envelope.revision } : null });
}

/**
 * Requires exclusive storage ownership: the relay (or any other authority owner) must be stopped.
 * Recovery of an interrupted transaction happens first, so the copied file is committed authority.
 */
export async function createBackup(configFile, destinationRoot) {
  const config = loadRelayConfig(configFile); directory(destinationRoot);
  const bootstrapToken = loadBootstrap(config.bootstrapFile);
  const ownership = await acquireOwnership(config.membershipFile, { purpose: 'backup' });
  try {
    const authority = openMembershipAuthority({ ownership, bootstrapToken }), state = authority.state();
    const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
    const target = path.join(path.resolve(destinationRoot), 'gumiho-link-' + stamp);
    fs.mkdirSync(target, { mode: 0o700 });
    try {
      const bootstrapBytes = fs.readFileSync(config.bootstrapFile);
      privateWrite(path.join(target, 'private-bootstrap.json'), bootstrapBytes);
      const membershipBytes = fs.readFileSync(ownership.membershipFile);
      if (sha256(membershipBytes) !== authority.digest()) throw new Error('Membership state changed during backup');
      privateWrite(path.join(target, 'private-membership.json'), membershipBytes);
      const membership = { file: 'private-membership.json', sha256: sha256(membershipBytes), schema: 2,
        storeId: state.storeId, generation: state.generation, revision: state.revision };
      const manifest = { protocol: 1, createdAt: new Date().toISOString(),
        bootstrap: { file: 'private-bootstrap.json', sha256: sha256(bootstrapBytes) }, membership };
      privateWrite(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
      verifyBackup(target);
      return target;
    } catch (failure) {
      for (const name of fs.readdirSync(target)) fs.unlinkSync(path.join(target, name));
      fs.rmdirSync(target); throw failure;
    }
  } finally { await ownership.release(); }
}

/**
 * Restore gate (no restore command exists): requires exclusive ownership and recovered current authority, then
 * refuses any backup that would restore historical authority. Never modifies anything.
 */
export async function checkRestore(configFile, backupDirectory) {
  const config = loadRelayConfig(configFile), bootstrapToken = loadBootstrap(config.bootstrapFile);
  const verified = verifyBackup(backupDirectory);
  if (!verified.hasMembership) return { restorable: false, reasons: ['backup holds no membership state'] };
  const backup = readMembershipFile(path.join(verified.root, 'private-membership.json'), { bootstrapToken });
  let ownership;
  try { ownership = await acquireOwnership(config.membershipFile, { purpose: 'restore-check' }); }
  catch (failure) { return { restorable: false, reasons: ['storage ownership unavailable (' + (failure.code ?? 'error') + ')'] }; }
  try { return assessRestore(openMembershipAuthority({ ownership, bootstrapToken }).identity(), backup); }
  catch (failure) {
    return { restorable: false, reasons: ['current authority cannot be established (' + (failure.code ?? 'error') + '); controlled reconstruction required'] };
  } finally { await ownership.release(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, first, second] = process.argv.slice(2);
  if (command === 'create' && first && second) console.log('Verified backup created at ' + await createBackup(first, second));
  else if (command === 'verify' && first && !second) {
    const verified = verifyBackup(first);
    console.log('Backup verified: ' + verified.root + (verified.schema === 1 ? ' (schema v1: historical, NOT restorable over a migrated store)' : ''));
  } else if (command === 'check-restore' && first && second) {
    const result = await checkRestore(first, second);
    console.log(result.restorable ? 'RESTORABLE: backup is not older than committed authority' : 'REFUSED: ' + result.reasons.join('; '));
    process.exitCode = result.restorable ? 0 : 1;
  }
  else throw new Error('Usage: backup.mjs create <relay-config> <destination-dir> | verify <backup-dir> | check-restore <relay-config> <backup-dir>');
}
