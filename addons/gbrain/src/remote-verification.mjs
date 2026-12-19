/**
 * Read-only GBrain acceptance seam. No provider client, embedding, sync, or
 * credential handling lives here. An integration must supply independently
 * authenticated allowed/denied readers and complete source-scoped observations.
 * Evidence is an observed integration receipt, not tamper-proof certification
 * or proof that a provider erased backups or logs.
 */
import { verifyProjection } from './projection-writer.mjs';

export const REMOTE_VERIFICATION_CONTRACT = 'molbio-gbrain-read-verification-v1';

function required(condition, message) { if (!condition) throw new Error(message); }
function sourceObservation(result, sourceId, principal) {
  required(result?.complete === true && result.sourceId === sourceId && result.principal === principal,
    'Incomplete or incorrectly scoped remote observation.');
}

/**
 * Adapter methods must only read already-indexed material:
 * inspectSource({sourceId}), readAs({sourceId,principal}),
 * findDeletedAs({sourceId,principal,tombstones}).
 * readAs returns all source documents as {relativePath,sourcePath,sourceId,
 * sha256,generation}; sourceId inside a document is the stable MolBio object ID.
 * For the denied principal it also returns deniedRoutes, the read routes on which
 * that reader was refused; they must cover adapter.deletionSurfaces.
 * Each response binds the GBrain source ID separately at its top level.
 */
export async function verifyRemoteProjection(output, adapter, input) {
  const local = verifyProjection(output);
  const manifest = local.manifest;
  const { sourceId, allowedPrincipal, deniedPrincipal } = input ?? {};
  required(typeof sourceId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(sourceId), 'A valid GBrain sourceId is required.');
  required(typeof allowedPrincipal === 'string' && allowedPrincipal && typeof deniedPrincipal === 'string' && deniedPrincipal && allowedPrincipal !== deniedPrincipal,
    'Independent allowed and denied principal identities are required.');
  required(adapter?.readOnly === true && ['inspectSource', 'readAs', 'findDeletedAs'].every(name => typeof adapter[name] === 'function'),
    'A read-only source/access/citation/deletion adapter is required.');
  required(manifest.entries.every(entry => entry.sourceId && entry.sourcePath), 'Publication lacks stable source identities; regenerate before remote acceptance.');
  const source = await adapter.inspectSource({ sourceId });
  required(source?.complete === true && source.sourceId === sourceId && source.projectionPath === local.output && source.generation === manifest.generation
    && source.receiptHash === manifest.receiptHash && source.sourceAccessEnforced === true,
  'Remote source configuration, generation, or source-level access enforcement is unverified.');
  const allowed = await adapter.readAs({ sourceId, principal: allowedPrincipal });
  sourceObservation(allowed, sourceId, allowedPrincipal);
  required(Array.isArray(allowed.documents) && allowed.documents.length === manifest.entries.length, 'Remote source is incomplete or contains extra documents.');
  const byPath = new Map(allowed.documents.map(doc => [doc.relativePath, doc]));
  required(byPath.size === allowed.documents.length && manifest.entries.every(entry => {
    const doc = byPath.get(entry.relativePath);
    return doc && doc.sourceId === entry.sourceId && doc.sourcePath === entry.sourcePath && doc.sha256 === entry.sha256 && doc.generation === manifest.generation;
  }), 'Remote citations do not match current stable IDs, paths, hashes, and freshness.');
  // A later re-addition at the same path is a current document.
  const tombstones = manifest.tombstones.filter(item => !manifest.generatedPaths.includes(item.relativePath));
  const denied = await adapter.readAs({ sourceId, principal: deniedPrincipal, tombstones });
  sourceObservation(denied, sourceId, deniedPrincipal);
  required(denied.accessDenied === true && Array.isArray(denied.documents) && denied.documents.length === 0,
    'Denied reader can access source documents or denial is unverified.');
  // The denied reader is checked on every route the removal check reads, not only on listing.
  const surfaces = adapter.deletionSurfaces;
  required(Array.isArray(surfaces) && surfaces.length > 0 && surfaces.every(route => typeof route === 'string' && route),
    'The adapter must name the read routes its removal and denial checks use.');
  required(Array.isArray(denied.deniedRoutes) && surfaces.every(route => denied.deniedRoutes.includes(route)),
    'Denied reader was not checked on every read route; denial is unverified.');
  const deletion = await adapter.findDeletedAs({ sourceId, principal: allowedPrincipal, tombstones });
  sourceObservation(deletion, sourceId, allowedPrincipal);
  const keys = [...new Set(tombstones.map(item => item.relativePath))].sort();
  required(Array.isArray(deletion.checkedPaths) && JSON.stringify([...new Set(deletion.checkedPaths)].sort()) === JSON.stringify(keys)
    && Array.isArray(deletion.remainingDocuments) && deletion.remainingDocuments.length === 0,
  'Deleted source documents remain searchable or deletion coverage is incomplete.');
  // The local tree could change during network reads. Never attest a new tree
  // using observations captured for its predecessor.
  const current = verifyProjection(output);
  required(current.manifest.receiptHash === manifest.receiptHash, 'Local publication changed during remote verification.');
  const verifiedAt = new Date().toISOString();
  return {
    stage: 'post-sync-acceptance',
    contract: REMOTE_VERIFICATION_CONTRACT, sourceId, projectionPath: local.output,
    generation: manifest.generation, receiptHash: manifest.receiptHash, verifiedAt,
    expiresAt: new Date(Date.parse(verifiedAt) + 60 * 60 * 1000).toISOString(),
    allowedPrincipal, deniedPrincipal, sourceAccess: 'verified', citations: 'verified',
    searchableDeletion: 'verified', documents: manifest.entries.length, deletedPaths: keys,
    deletionSurfaces: [...surfaces], deniedRoutes: [...denied.deniedRoutes],
    limitation: 'Observes current source reads/search only; does not prove erasure from backups, provider logs, or every remote store.',
  };
}

/** Fail closed for old generations, stale observations, and missing checks. */
export function checkIngestionReadiness(output, evidence, sourceId, now = Date.now()) {
  let local;
  try { local = verifyProjection(output); }
  catch (error) { return { publishReady: false, ingestionReady: false, reason: error.message }; }
  const expectedDeleted = [...new Set(local.manifest.tombstones.filter(item => !local.manifest.generatedPaths.includes(item.relativePath)).map(item => item.relativePath))].sort();
  const valid = evidence?.contract === REMOTE_VERIFICATION_CONTRACT
    && typeof sourceId === 'string' && evidence.sourceId === sourceId
    && evidence.projectionPath === local.output && evidence.generation === local.manifest.generation
    && evidence.receiptHash === local.manifest.receiptHash
    && evidence.sourceAccess === 'verified' && evidence.citations === 'verified' && evidence.searchableDeletion === 'verified'
    && evidence.documents === local.manifest.entries.length && Array.isArray(evidence.deletedPaths)
    && JSON.stringify([...new Set(evidence.deletedPaths)].sort()) === JSON.stringify(expectedDeleted)
    && typeof evidence.allowedPrincipal === 'string' && evidence.allowedPrincipal
    && typeof evidence.deniedPrincipal === 'string' && evidence.deniedPrincipal && evidence.allowedPrincipal !== evidence.deniedPrincipal
    && Number.isFinite(Date.parse(evidence.verifiedAt)) && Date.parse(evidence.verifiedAt) <= now
    && Date.parse(evidence.expiresAt) > now && Date.parse(evidence.expiresAt) - Date.parse(evidence.verifiedAt) <= 60 * 60 * 1000;
  return { publishReady: true, ingestionReady: Boolean(valid), postSyncAccepted: Boolean(valid), stage: 'post-sync-acceptance', sourceId, generation: local.manifest.generation,
    reason: valid ? 'Current source-scoped access, citation, and searchable-deletion observations match this publication.' : 'Current source-scoped remote verification evidence is missing, stale, or does not match this publication.',
    limitation: 'Evidence records adapter observations; local files and self-authored receipts are not tamper-proof remote enforcement.' };
}
