import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PERSIST_OUTCOMES, restoreTeams } from './core.mjs';
import {
  MAX_STORE_BYTES, SchemaError, bootstrapFingerprint, digestBytes, isDigest, isUuid, isCanonicalRevision,
  newEnvelope, parseRevision, serializeMembership, validateEnvelope, validateTransition
} from './membership-schema.mjs';
import { isOwnership } from './storage-lock.mjs';

/**
 * Shared membership persistence authority (the only membership writer).
 * Requires managed exclusive ownership (storage-lock.mjs) before any read or write.
 * Commit sequence: stage+fsync -> durable intent -> atomic replace -> directory fsync -> finalize -> ack.
 */
export const OUTCOME = PERSIST_OUTCOMES;
export const INTENT_FILENAME = '.gumiho-membership.intent.json';
export const IDENTITY_FILENAME = '.gumiho-membership.identity.json';
const STRAY = /^\.gumiho-membership\.[a-f0-9-]{36}\.(?:staged|intent-tmp)$/;
const intentPattern = /^\.gumiho-membership\.[a-f0-9-]{36}\.staged$/;

export class AuthorityError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new AuthorityError(code, message); };

// ---------------------------------------------------------------- file helpers
function readRegular(file, maximum = MAX_STORE_BYTES) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (failure) { if (failure.code === 'ENOENT') return null; throw failure; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) refuse('invalid_file', 'Invalid membership storage file');
  if ((stat.mode & 0o077) !== 0) refuse('invalid_file', 'Membership storage file must not be readable by group or other users');
  return fs.readFileSync(file);
}
function syncDirectory(directory) {
  const handle = fs.openSync(directory, 'r');
  try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
}
/** Exclusive private creation with content synchronization; never reuses an existing name. */
function createPrivateFile(file, bytes, beforeSync = () => {}) {
  const handle = fs.openSync(file, 'wx', 0o600);
  try {
    inheritDirectoryOwner(handle, path.dirname(file));
    fs.writeFileSync(handle, bytes);
    beforeSync();
    fs.fsyncSync(handle);
  } finally { fs.closeSync(handle); }
}
/** A root-run operator or backup must not leave root-owned authority files the service user cannot open. */
export function inheritDirectoryOwner(handle, directory) {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    const { uid, gid } = fs.statSync(directory);
    fs.fchownSync(handle, uid, gid);
  }
}
const unlinkQuiet = file => { try { fs.unlinkSync(file); } catch { /* best effort */ } };

// ---------------------------------------------------------------- parsing / migration
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** Strict parse. Returns { schema: 1, legacy } or { schema: 2, envelope }. Throws AuthorityError. */
export function parseMembershipBytes(bytes, { bootstrapToken, clock = Date.now }) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { refuse('invalid_store', 'Membership state is not valid JSON'); }
  try {
    if (value?.version === 1) {
      if (!exactKeys(value, ['version', 'teams'])) refuse('invalid_store', 'Invalid schema v1 membership state');
      restoreTeams(value.teams, clock);
      return { schema: 1, legacy: value };
    }
    if (value?.version === 2) {
      validateEnvelope(value);
      if (value.bootstrapFingerprint !== bootstrapFingerprint(bootstrapToken))
        refuse('bootstrap_mismatch', 'Membership store is bound to a different bootstrap authority');
      restoreTeams(value.teams, clock);
      return { schema: 2, envelope: value };
    }
  } catch (failure) {
    if (failure instanceof AuthorityError) throw failure;
    if (failure instanceof SchemaError || failure?.code === 'invalid_store') refuse('invalid_store', 'Invalid membership state');
    throw failure;
  }
  refuse('unsupported_schema', 'Unsupported membership schema');
}

/**
 * v1 -> v2. Preserves team/member identifiers, roles and credential hashes; outstanding invitations
 * are invalidated (dropped). Caller supplies the persistent store identity.
 */
export function migrateV1ToV2(legacy, { bootstrapToken, storeId, generation = 1 }) {
  return newEnvelope({ bootstrapToken, storeId, generation, revision: '1',
    teams: legacy.teams.map(team => ({ id: team.id, name: team.name,
      members: team.members.map(({ id, name, role, tokenHash }) => ({ id, name, role, tokenHash })), invites: [] })) });
}

/** Read-only validation of a membership file that is NOT live authority (e.g. inside a backup). */
export function readMembershipFile(file, { bootstrapToken, clock } = {}) {
  const bytes = readRegular(file);
  if (bytes === null) refuse('missing_state', 'Membership file does not exist');
  return { ...parseMembershipBytes(bytes, { bootstrapToken, clock }), digest: digestBytes(bytes) };
}

// ---------------------------------------------------------------- intent / identity marker
function parseIntent(bytes) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { refuse('corrupt_intent', 'Transaction intent is not valid JSON'); }
  const side = item => exactKeys(item, ['revision', 'digest']) && isCanonicalRevision(item.revision) && isDigest(item.digest);
  if (!exactKeys(value, ['version', 'transactionId', 'storeId', 'previous', 'next', 'stagedFile']) || value.version !== 1 ||
      !isUuid(value.transactionId) || !isUuid(value.storeId) || !side(value.next) ||
      (value.previous !== null && !side(value.previous)) ||
      value.stagedFile !== `.gumiho-membership.${value.transactionId}.staged` || !intentPattern.test(value.stagedFile))
    refuse('corrupt_intent', 'Transaction intent is corrupt');
  const expected = value.previous === null ? 0n : parseRevision(value.previous.revision) + 1n;
  if (parseRevision(value.next.revision) !== (value.previous === null ? 1n : expected))
    refuse('contradictory_evidence', 'Transaction intent revisions are not sequential');
  return value;
}
function readIdentityMarker(directory) {
  const bytes = readRegular(path.join(directory, IDENTITY_FILENAME), 1024);
  if (bytes === null) return null;
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { refuse('corrupt_identity', 'Store identity marker is corrupt'); }
  if (!exactKeys(value, ['version', 'storeId']) || value.version !== 1 || !isUuid(value.storeId))
    refuse('corrupt_identity', 'Store identity marker is corrupt');
  return value;
}
function ensureIdentityMarker(directory, storeId) {
  const marker = readIdentityMarker(directory);
  if (marker !== null) {
    if (marker.storeId !== storeId) refuse('store_identity_mismatch', 'Membership store identity does not match the identity marker');
    return;
  }
  createPrivateFile(path.join(directory, IDENTITY_FILENAME), Buffer.from(JSON.stringify({ version: 1, storeId })));
  syncDirectory(directory);
}

// ---------------------------------------------------------------- authority
/**
 * @param {object} options
 * @param ownership managed exclusive ownership (storage-lock.acquireOwnership)
 * @param bootstrapToken configured bootstrap credential (bound to the store by fingerprint)
 * @param hooks optional fault-injection callback invoked with a point name; may throw or kill the process
 *   (points: before-stage-sync, before-intent, after-intent, before-replace, after-replace, before-finalize).
 *   Never wired to configuration; for tests only.
 */
export function openMembershipAuthority({ ownership, bootstrapToken, clock = Date.now, hooks = () => {} }) {
  if (!isOwnership(ownership)) throw new AuthorityError('ownership_required', 'Managed exclusive storage ownership is required');
  ownership.assertHeld();
  const directory = ownership.directory, target = ownership.membershipFile;
  const intentFile = path.join(directory, INTENT_FILENAME);
  let current = null, currentDigest = null, unhealthy = null;

  const transact = (next, previous) => {
    const transactionId = randomUUID();
    const stagedName = `.gumiho-membership.${transactionId}.staged`, staged = path.join(directory, stagedName);
    const tempIntent = path.join(directory, `.gumiho-membership.${transactionId}.intent-tmp`);
    let bytes, intentRenamed = false;
    try {
      ownership.assertHeld();
      validateTransition(previous?.envelope ?? null, next);
      restoreTeams(next.teams, clock);
      bytes = serializeMembership(next);
      createPrivateFile(staged, bytes, () => hooks('before-stage-sync'));
      hooks('before-intent');
      const intent = Buffer.from(JSON.stringify({ version: 1, transactionId, storeId: next.storeId,
        previous: previous ? { revision: previous.revision, digest: previous.digest } : null,
        next: { revision: next.revision, digest: digestBytes(bytes) }, stagedFile: stagedName }));
      createPrivateFile(tempIntent, intent);
      fs.renameSync(tempIntent, intentFile); intentRenamed = true;
      syncDirectory(directory);
    } catch (failure) {
      if (!intentRenamed) {
        unlinkQuiet(tempIntent); unlinkQuiet(staged);
        return { outcome: OUTCOME.NOT_COMMITTED, error: failure };
      }
      unhealthy = failure; return { outcome: OUTCOME.COMMIT_UNCERTAIN, error: failure };
    }
    try {
      hooks('after-intent');
      ensureIdentityMarker(directory, next.storeId);
      hooks('before-replace');
      fs.renameSync(staged, target);
      hooks('after-replace');
      syncDirectory(directory);
      hooks('before-finalize');
      fs.unlinkSync(intentFile);
      syncDirectory(directory);
    } catch (failure) {
      unhealthy = failure; return { outcome: OUTCOME.COMMIT_UNCERTAIN, error: failure };
    }
    current = structuredClone(next); currentDigest = digestBytes(bytes);
    return { outcome: OUTCOME.COMMITTED };
  };

  const recoverIntent = () => {
    const intentBytes = readRegular(intentFile, 4096);
    if (intentBytes === null) return;
    const intent = parseIntent(intentBytes);
    const currentBytes = readRegular(target), digest = currentBytes === null ? null : digestBytes(currentBytes);
    if (digest !== intent.next.digest) {
      const matchesPrevious = intent.previous === null ? digest === null : digest === intent.previous.digest;
      if (!matchesPrevious) refuse('contradictory_evidence', 'Membership state matches neither side of the interrupted transaction');
      const staged = readRegular(path.join(directory, intent.stagedFile));
      if (staged === null) refuse('missing_staged', 'Interrupted transaction has no staged state');
      if (digestBytes(staged) !== intent.next.digest) refuse('contradictory_evidence', 'Staged state does not match the intent digest');
      const parsed = parseMembershipBytes(staged, { bootstrapToken, clock });
      if (parsed.schema !== 2 || parsed.envelope.storeId !== intent.storeId || parsed.envelope.revision !== intent.next.revision)
        refuse('contradictory_evidence', 'Staged state does not match the intent identity');
      fs.renameSync(path.join(directory, intent.stagedFile), target);
      syncDirectory(directory);
    }
    ensureIdentityMarker(directory, intent.storeId);
    fs.unlinkSync(intentFile);
    unlinkQuiet(path.join(directory, intent.stagedFile));
    syncDirectory(directory);
  };

  // ---- startup recovery (exclusive ownership held, before any authenticated service)
  recoverIntent();
  for (const name of fs.readdirSync(directory)) if (STRAY.test(name)) unlinkQuiet(path.join(directory, name));
  const bytes = readRegular(target), marker = readIdentityMarker(directory);
  if (bytes === null) {
    if (marker !== null) refuse('membership_missing', 'Membership state is missing but this store was initialized; refusing to start empty');
    const initial = newEnvelope({ bootstrapToken, storeId: randomUUID() });
    const result = transact(initial, null);
    if (result.outcome !== OUTCOME.COMMITTED) refuse('initialization_failed', 'Could not initialize membership state: ' + result.outcome);
  } else {
    const parsed = parseMembershipBytes(bytes, { bootstrapToken, clock }), digest = digestBytes(bytes);
    if (parsed.schema === 2) {
      ensureIdentityMarker(directory, parsed.envelope.storeId);
      current = structuredClone(parsed.envelope); currentDigest = digest;
    } else {
      if (marker !== null) refuse('unsafe_downgrade', 'Schema v1 membership found in a store already migrated to v2; refusing to migrate');
      const backup = path.join(directory, `.gumiho-membership.pre-v2.${digest.slice(0, 16)}.bak`);
      if (!fs.existsSync(backup)) { createPrivateFile(backup, bytes); syncDirectory(directory); }
      const migrated = migrateV1ToV2(parsed.legacy, { bootstrapToken, storeId: randomUUID() });
      const result = transact(migrated, { revision: '0', digest, envelope: null });
      if (result.outcome !== OUTCOME.COMMITTED) refuse('migration_failed', 'Schema migration did not commit: ' + result.outcome);
    }
  }

  return Object.freeze({
    /** Committed membership envelope (deep copy) for constructing a RelayCore. */
    state: () => structuredClone(current),
    identity: () => ({ storeId: current.storeId, generation: current.generation, revision: current.revision }),
    health: () => ({ state: unhealthy === null ? 'HEALTHY' : 'UNHEALTHY', reason: unhealthy === null ? null : 'commit_uncertain' }),
    /** Digest of the exact bytes of the committed authoritative file. */
    digest: () => currentDigest,
    /** RelayCore `persist` contract: returns the classified outcome, never throws. */
    commit(next) {
      if (unhealthy !== null) return OUTCOME.COMMIT_UNCERTAIN;
      const result = transact(next, { revision: current.revision, digest: currentDigest, envelope: current });
      return result.outcome;
    }
  });
}
