import { createHash } from 'node:crypto';

/**
 * Membership schema v2: envelope validation, canonical serialization, digests and transition rules.
 * Pure module: no filesystem, no process state. Team payload validation stays in core.mjs
 * (restoreTeams); this module validates only the authority envelope and provisioning records.
 */
export const SCHEMA_VERSION = 2;
export const MAX_STORE_BYTES = 2097152;            // serialized membership limit (unchanged from schema v1)
export const MAX_PROVISIONING_RECORDS = 2048;      // per generation; reviewable engineering parameter
export const MAX_REVISION = 9223372036854775807n;  // 2^63 - 1
export const MAX_GENERATION = 2147483647;
export const PROVISIONING_KINDS = Object.freeze(['JOIN', 'FOUNDER']);
export const PROVISIONING_STATES = Object.freeze(['RESERVED', 'COMMITTED', 'REVOKED']);

export class SchemaError extends Error {
  constructor(message) { super(message); this.code = 'invalid_store'; }
}
const bad = message => { throw new SchemaError(message); };

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hexDigest = /^[a-f0-9]{64}$/;
const revisionPattern = /^(?:0|[1-9][0-9]{0,18})$/;

export const sha256Hex = value => createHash('sha256').update(value).digest('hex');
export const isUuid = value => typeof value === 'string' && uuidPattern.test(value);
export const isDigest = value => typeof value === 'string' && hexDigest.test(value);

/** Canonical decimal: no sign, no leading zeros, no whitespace, at most 2^63-1. */
export const isCanonicalRevision = value =>
  typeof value === 'string' && revisionPattern.test(value) && BigInt(value) <= MAX_REVISION;
export const parseRevision = value => {
  if (!isCanonicalRevision(value)) bad('Invalid revision');
  return BigInt(value);
};
export const nextRevision = value => {
  const next = parseRevision(value) + 1n;
  if (next > MAX_REVISION) bad('Revision exhausted');
  return next.toString();
};

/** Domain-separated fingerprint binding a store to its configured bootstrap authority. */
export const bootstrapFingerprint = bootstrapToken =>
  sha256Hex('gumiho-link:bootstrap-authority:v1\n' + bootstrapToken);

const exact = (value, keys, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)))
    bad('Invalid ' + label);
  return value;
};

export function validateProvisioningRecord(record) {
  exact(record, ['id', 'kind', 'state', 'teamId', 'memberId', 'revision'], 'provisioning record');
  if (!isDigest(record.id) || !PROVISIONING_KINDS.includes(record.kind) ||
      !PROVISIONING_STATES.includes(record.state) ||
      (record.teamId !== null && !isUuid(record.teamId)) ||
      (record.memberId !== null && !isUuid(record.memberId)) || !isCanonicalRevision(record.revision))
    bad('Invalid provisioning record');
  return record;
}

/** Structural validation only. RH-07 owns provisioning semantics. */
export function validateProvisioning(provisioning) {
  exact(provisioning, ['records'], 'provisioning');
  if (!Array.isArray(provisioning.records) || provisioning.records.length > MAX_PROVISIONING_RECORDS)
    bad('Invalid provisioning records');
  const seen = new Set();
  for (const record of provisioning.records) {
    validateProvisioningRecord(record);
    if (seen.has(record.id)) bad('Duplicate provisioning record');
    seen.add(record.id);
  }
  return provisioning;
}

/** Validates everything except the team payload, which the caller validates (core.restoreTeams). */
export function validateEnvelope(state) {
  exact(state, ['version', 'storeId', 'generation', 'revision', 'bootstrapFingerprint', 'provisioning', 'teams'],
    'membership envelope');
  if (state.version !== SCHEMA_VERSION) bad('Unsupported membership schema');
  if (!isUuid(state.storeId)) bad('Invalid store identity');
  if (!Number.isSafeInteger(state.generation) || state.generation < 1 || state.generation > MAX_GENERATION)
    bad('Invalid authority generation');
  parseRevision(state.revision);
  if (!isDigest(state.bootstrapFingerprint)) bad('Invalid bootstrap fingerprint');
  validateProvisioning(state.provisioning);
  if (!Array.isArray(state.teams)) bad('Invalid teams');
  return state;
}

/** Fixed key order so equal states always serialize to equal bytes. */
export function canonicalEnvelope(state) {
  return { version: state.version, storeId: state.storeId, generation: state.generation,
    revision: state.revision, bootstrapFingerprint: state.bootstrapFingerprint,
    provisioning: { records: state.provisioning.records.map(r => ({ id: r.id, kind: r.kind, state: r.state,
      teamId: r.teamId, memberId: r.memberId, revision: r.revision })) },
    teams: state.teams };
}

export function serializeMembership(state) {
  validateEnvelope(state);
  const bytes = Buffer.from(JSON.stringify(canonicalEnvelope(state)), 'utf8');
  if (bytes.length > MAX_STORE_BYTES) bad('Membership state exceeds the storage limit');
  return bytes;
}
export const digestBytes = bytes => sha256Hex(bytes);

/**
 * The only transitions the shared authority accepts: same store, revision + 1, bootstrap binding
 * unchanged, generation unchanged or + 1; within one generation no provisioning record may disappear.
 */
export function validateTransition(previous, next) {
  validateEnvelope(next);
  if (previous === null) return next;
  if (next.storeId !== previous.storeId) bad('Store identity changed');
  if (next.bootstrapFingerprint !== previous.bootstrapFingerprint) bad('Bootstrap authority changed');
  if (parseRevision(next.revision) !== parseRevision(previous.revision) + 1n) bad('Revision is not sequential');
  if (next.generation === previous.generation) {
    const kept = new Set(next.provisioning.records.map(r => r.id));
    if (previous.provisioning.records.some(r => !kept.has(r.id))) bad('Provisioning record removed within generation');
  } else if (next.generation !== previous.generation + 1) bad('Generation must advance by one');
  return next;
}

export function newEnvelope({ bootstrapToken, storeId, generation = 1, revision = '1', teams = [], provisioning }) {
  return { version: SCHEMA_VERSION, storeId, generation, revision,
    bootstrapFingerprint: bootstrapFingerprint(bootstrapToken),
    provisioning: provisioning ?? { records: [] }, teams };
}
