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
const PREVIOUS = /^\.gumiho-membership\.([a-f0-9-]{36})\.previous$/;
const MIGRATION_PENDING = /^\.gumiho-membership\.pre-v2\.[a-f0-9]{16}\.bak$/;
const MIGRATION_SEALED = /^\.gumiho-membership\.pre-v2\.[a-f0-9]{16}\.committed$/;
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
const unlinkIfPresent = file => { try { fs.unlinkSync(file); } catch (failure) { if (failure.code !== 'ENOENT') throw failure; } };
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
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/**
 * @param {object} options
 * @param ownership managed exclusive ownership (storage-lock.acquireOwnership)
 * @param bootstrapToken configured bootstrap credential (bound to the store by fingerprint)
 * @param initialize true only for explicit initialization (`main.mjs --init-membership`, development mode, tests):
 *   a brand-new store is created only in a directory that holds no authority evidence at all.
 * @param hooks optional fault-injection callback invoked with a point name; may throw or kill the process
 *   (points: before-stage-sync, before-intent, before-intent-sync, after-intent, before-replace, after-replace,
 *   before-finalize, after-intent-unlink, before-previous-cleanup, after-previous-unlink). Never wired to configuration; for tests only.
 */
export function openMembershipAuthority({ ownership, bootstrapToken, clock = Date.now, hooks = () => {}, initialize = false }) {
  if (!isOwnership(ownership)) throw new AuthorityError('ownership_required', 'Managed exclusive storage ownership is required');
  ownership.assertHeld();
  const directory = ownership.directory, target = ownership.membershipFile;
  const intentFile = path.join(directory, INTENT_FILENAME);
  let current = null, currentDigest = null, unhealthy = null;
  const sync = () => syncDirectory(directory);

  const transact = (next, previous) => {
    const transactionId = randomUUID();
    const stagedName = `.gumiho-membership.${transactionId}.staged`, staged = path.join(directory, stagedName);
    const previousFile = path.join(directory, `.gumiho-membership.${transactionId}.previous`);
    const tempIntent = path.join(directory, `.gumiho-membership.${transactionId}.intent-tmp`);
    let bytes, intentMayExist = false;
    const cleanup = () => { unlinkQuiet(tempIntent); unlinkQuiet(staged); unlinkQuiet(previousFile); };
    try {
      ownership.assertHeld();
      if (fs.existsSync(intentFile)) throw Object.assign(new Error('Unexpected transaction intent'), { uncertain: true });
      validateTransition(previous?.envelope ?? null, next);
      restoreTeams(next.teams, clock);
      bytes = serializeMembership(next);
      if (previous) {
        const onDisk = readRegular(target);
        if (onDisk === null || digestBytes(onDisk) !== previous.digest)
          throw Object.assign(new Error('Membership authority changed outside the transaction'), { uncertain: true });
      }
      createPrivateFile(staged, bytes, () => hooks('before-stage-sync'));
      // Keep the previous state (hard link) so recovery can validate the full transition after replacement.
      if (previous) fs.linkSync(target, previousFile);
      hooks('before-intent');
      const intent = Buffer.from(JSON.stringify({ version: 1, transactionId, storeId: next.storeId,
        previous: previous ? { revision: previous.revision, digest: previous.digest } : null,
        next: { revision: next.revision, digest: digestBytes(bytes) }, stagedFile: stagedName }));
      createPrivateFile(tempIntent, intent);
      intentMayExist = true;               // from here the durable evidence may have changed
      try { fs.renameSync(tempIntent, intentFile); }
      catch (failure) {
        let present = null;
        try { fs.lstatSync(intentFile); present = true; } catch (inspect) { if (inspect.code === 'ENOENT') present = false; }
        if (present !== false) throw failure;       // cannot prove the intent was not installed
        intentMayExist = false; throw failure;      // provably not installed: safe to roll back
      }
      hooks('before-intent-sync');
      sync();
    } catch (failure) {
      if (!intentMayExist && !failure?.uncertain) { cleanup(); return { outcome: OUTCOME.NOT_COMMITTED, error: failure }; }
      if (!intentMayExist) cleanup();              // uncertain by authority tampering, but nothing of ours is durable
      unhealthy = failure; return { outcome: OUTCOME.COMMIT_UNCERTAIN, error: failure };
    }
    try {
      hooks('after-intent');
      ownership.assertHeld();
      ensureIdentityMarker(directory, next.storeId);
      hooks('before-replace');
      ownership.assertHeld();
      fs.renameSync(staged, target);
      hooks('after-replace');
      sync();
      hooks('before-finalize');
      ownership.assertHeld();
      fs.unlinkSync(intentFile);
      hooks('after-intent-unlink');
      sync();
      // The previous-state evidence outlives the intent until the intent removal is durable; startup validates an orphaned
      // previous file against the installed state. COMMITTED is acknowledged only once cleanup is durable as well.
      hooks('before-previous-cleanup');
      unlinkIfPresent(previousFile);
      hooks('after-previous-unlink');
      sync();
    } catch (failure) {
      unhealthy = failure; return { outcome: OUTCOME.COMMIT_UNCERTAIN, error: failure };
    }
    current = structuredClone(next); currentDigest = digestBytes(bytes);
    return { outcome: OUTCOME.COMMITTED };
  };

  /** Validates an interrupted transaction completely before it is installed, finalized or its evidence deleted. */
  const recoverIntent = () => {
    const intentBytes = readRegular(intentFile, 4096);
    if (intentBytes === null) return;
    const intent = parseIntent(intentBytes);
    const stagedFile = path.join(directory, intent.stagedFile);
    const previousFile = path.join(directory, `.gumiho-membership.${intent.transactionId}.previous`);
    const currentBytes = readRegular(target), digest = currentBytes === null ? null : digestBytes(currentBytes);
    const contradiction = message => refuse('contradictory_evidence', message);
    const nextOf = bytes => {
      const parsed = parseMembershipBytes(bytes, { bootstrapToken, clock });
      if (parsed.schema !== 2 || parsed.envelope.storeId !== intent.storeId || parsed.envelope.revision !== intent.next.revision)
        contradiction('Next state does not match the transaction intent');
      return parsed.envelope;
    };
    let previousParsed = null;
    if (intent.previous === null) {
      if (fs.existsSync(previousFile)) contradiction('Unexpected previous-state evidence');
    } else {
      const previousBytes = readRegular(previousFile);
      if (previousBytes === null) refuse('missing_previous', 'Interrupted transaction has no previous-state evidence');
      if (digestBytes(previousBytes) !== intent.previous.digest) contradiction('Previous-state evidence does not match the intent digest');
      previousParsed = parseMembershipBytes(previousBytes, { bootstrapToken, clock });
    }
    const installed = digest === intent.next.digest;
    let nextEnvelope, stagedBytes = null;
    if (installed) nextEnvelope = nextOf(currentBytes);
    else {
      const matchesPrevious = intent.previous === null ? digest === null : digest === intent.previous.digest;
      if (!matchesPrevious) contradiction('Membership state matches neither side of the interrupted transaction');
      stagedBytes = readRegular(stagedFile);
      if (stagedBytes === null) refuse('missing_staged', 'Interrupted transaction has no staged state');
      if (digestBytes(stagedBytes) !== intent.next.digest) contradiction('Staged state does not match the intent digest');
      nextEnvelope = nextOf(stagedBytes);
    }
    // A matching digest is not enough: the accepted authority transition rules must hold.
    if (previousParsed === null) { if (nextEnvelope.revision !== '1') contradiction('Initial state must have revision 1'); }
    else {
      if (previousParsed.schema === 2 && previousParsed.envelope.revision !== intent.previous.revision) contradiction('Previous revision does not match the intent');
      if (previousParsed.schema === 1 && intent.previous.revision !== '0') contradiction('Previous revision does not match the intent');
      validateStep(previousParsed, nextEnvelope);
    }
    if (!installed) { fs.renameSync(stagedFile, target); sync(); }
    ensureIdentityMarker(directory, intent.storeId);
    fs.unlinkSync(intentFile);
    sync();                                   // intent removal durable before any supporting evidence is removed
    unlinkQuiet(stagedFile); unlinkIfPresent(previousFile);
    sync();
  };

  /** Transition rules between a preserved previous state and its successor (shared by intent and orphan recovery). */
  const validateStep = (previousParsed, nextEnvelope) => {
    const contradiction = message => refuse('contradictory_evidence', message);
    try {
      if (previousParsed.schema === 2) validateTransition(previousParsed.envelope, nextEnvelope);
      else {
        const expected = migrateV1ToV2(previousParsed.legacy, { bootstrapToken, storeId: nextEnvelope.storeId, generation: nextEnvelope.generation });
        if (nextEnvelope.revision !== '1' || nextEnvelope.generation !== 1 || !deepEqual(expected.teams, nextEnvelope.teams) ||
            !deepEqual(expected.provisioning, nextEnvelope.provisioning) || expected.bootstrapFingerprint !== nextEnvelope.bootstrapFingerprint)
          contradiction('Migrated state is not equivalent to the previous schema v1 state');
      }
    } catch (failure) { if (failure instanceof SchemaError) contradiction(failure.message); throw failure; }
  };

  /**
   * Previous-state evidence with no intent: either residue of a transaction that never installed (previous == current),
   * or a finalization interrupted after the intent was removed. The latter is validated like any transaction before
   * the evidence is discarded; anything else fails closed and is preserved.
   */
  const recoverOrphans = () => {
    const orphans = names().filter(name => PREVIOUS.test(name));
    if (!orphans.length) return;
    if (fs.existsSync(intentFile)) refuse('contradictory_evidence', 'Previous-state evidence does not belong to the pending intent');
    const currentBytes = readRegular(target);
    if (currentBytes === null) refuse('membership_missing', 'Previous-state evidence exists but the membership state is missing');
    for (const name of orphans) {
      const previousFile = path.join(directory, name), previousBytes = readRegular(previousFile);
      if (previousBytes === null) continue;
      if (digestBytes(previousBytes) !== digestBytes(currentBytes)) {
        const previousParsed = parseMembershipBytes(previousBytes, { bootstrapToken, clock });
        const parsed = parseMembershipBytes(currentBytes, { bootstrapToken, clock });
        if (parsed.schema !== 2) refuse('contradictory_evidence', 'Installed state is not a schema v2 successor of the preserved previous state');
        validateStep(previousParsed, parsed.envelope);
        if (previousParsed.schema === 2 && parsed.envelope.storeId !== previousParsed.envelope.storeId)
          refuse('contradictory_evidence', 'Store identity differs from the preserved previous state');
        ensureIdentityMarker(directory, parsed.envelope.storeId);
      }
      unlinkIfPresent(previousFile);
    }
    sync();
  };

  const names = () => fs.readdirSync(directory);
  /** After a committed v2 state exists, the pre-migration copy is sealed as historical (never restorable evidence). */
  const sealMigrationEvidence = () => {
    let changed = false;
    for (const name of names()) if (MIGRATION_PENDING.test(name)) {
      fs.renameSync(path.join(directory, name), path.join(directory, name.replace(/\.bak$/, '.committed'))); changed = true;
    }
    if (changed) sync();
  };

  // ---- startup recovery (exclusive ownership held, before any authenticated service)
  recoverIntent();
  recoverOrphans();
  for (const name of names()) if (STRAY.test(name)) unlinkQuiet(path.join(directory, name));
  const bytes = readRegular(target), marker = readIdentityMarker(directory);
  const pendingBackups = names().filter(name => MIGRATION_PENDING.test(name));
  const sealedBackups = names().filter(name => MIGRATION_SEALED.test(name));
  if (bytes === null) {
    if (marker !== null || pendingBackups.length || sealedBackups.length)
      refuse('membership_missing', 'Membership state is missing but this store has prior authority evidence; refusing to start empty');
    if (!initialize)
      refuse('not_initialized', 'No membership store exists; initialize it explicitly (main.mjs --init-membership) before starting');
    const result = transact(newEnvelope({ bootstrapToken, storeId: randomUUID() }), null);
    if (result.outcome !== OUTCOME.COMMITTED) refuse('initialization_failed', 'Could not initialize membership state: ' + result.outcome);
  } else {
    const parsed = parseMembershipBytes(bytes, { bootstrapToken, clock }), digest = digestBytes(bytes);
    if (parsed.schema === 2) {
      if (marker === null) refuse('identity_marker_missing', 'Membership state exists without its store identity marker; refusing to adopt it');
      if (marker.storeId !== parsed.envelope.storeId) refuse('store_identity_mismatch', 'Membership store identity does not match the identity marker');
      current = structuredClone(parsed.envelope); currentDigest = digest;
      sealMigrationEvidence();
    } else {
      // One-way boundary: a schema v1 file is only ever migrated when nothing proves a v2 authority existed here.
      if (marker !== null || sealedBackups.length)
        refuse('unsafe_downgrade', 'Schema v1 membership found where a v2 authority already existed; historical restore is not supported');
      const backupName = `.gumiho-membership.pre-v2.${digest.slice(0, 16)}.bak`;
      if (pendingBackups.some(name => name !== backupName))
        refuse('migration_evidence_conflict', 'A different schema v1 file was already staged for migration; manual review required');
      if (!pendingBackups.length) { createPrivateFile(path.join(directory, backupName), bytes); sync(); }
      const migrated = migrateV1ToV2(parsed.legacy, { bootstrapToken, storeId: randomUUID() });
      const result = transact(migrated, { revision: '0', digest, envelope: null });
      if (result.outcome !== OUTCOME.COMMITTED) refuse('migration_failed', 'Schema migration did not commit: ' + result.outcome);
      sealMigrationEvidence();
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
