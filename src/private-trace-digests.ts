/** Export-action-only ownership of exact trace bytes. No persistent index. */
import { mapNotebookExportNoteLinks } from "./notebook-export-package";
import { sha256HexFromBytes } from "./notebook-checksum";
import { MAX_ABIF_ARTIFACT_BYTES } from "./plasmid/ab1-attest";
import { privateArtifactReferences, privateEmbeddedArtifactReferences, resolveEmbeddedArtifactPath } from "./notebook-export-linked-artifacts";
import { NotebookExportPrivacyError, visitNotebookExportReviewedSources, type NotebookExportPrivateReference } from "./notebook-export-privacy";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { isManagedExportPath } from "./notebook-export-root";
import type { NotebookExportPrivateArtifactReference } from "./notebook-export-plan";

export const PRIVATE_TRACE_COPY_OMISSION = "a copy of a private trace file";
type TraceFile = { path: string; name?: string; basename?: string; stat?: { mtime: number; size: number }; bytes?: ArrayBuffer | Uint8Array };
type TraceReader<F extends TraceFile> = (file: F) => Promise<ArrayBuffer | Uint8Array>;

export function isExportTrace(path: string, bytes?: ArrayBuffer | Uint8Array): boolean {
  const view = bytes instanceof Uint8Array ? bytes : bytes && new Uint8Array(bytes);
  return /\.(?:ab1|abi|abif)$/i.test(path) || !!view && view[0] === 65 && view[1] === 66 && view[2] === 73 && view[3] === 70;
}

export class PrivateTraceDigests<F extends TraceFile = TraceFile> {
  readonly digests: Map<string, number>;
  revisions: Record<string, string> = {};
  private readonly paths = new Set<string>();
  private read?: TraceReader<F>;
  private readonly frozenSizes = new Set<number>();
  constructor(
    references: readonly NotebookExportPrivateReference[],
    privateArtifacts: readonly NotebookExportPrivateArtifactReference[],
    private readonly files: readonly F[],
    resolve?: (target: string, source: string) => string | undefined,
    known: ReadonlyMap<string, number> = new Map(),
  ) {
    this.digests = new Map(known);
    for (const size of known.values()) this.frozenSizes.add(size);
    const capturedOwners = new Set(references.filter(ref => ref.privateText).map(ref => ref.path));
    // Resolved embeds also carry display aliases. Rebuild pathless declarations
    // from source, so those aliases cannot bind to unrelated same-named files.
    const artifacts = privateArtifacts.filter(artifact => artifact.path || !capturedOwners.has(artifact.ownerPath));
    for (const ref of references) {
      if (!ref.privateText) continue;
      artifacts.push(...privateArtifactReferences(parseSourceFrontmatter(ref.privateText).frontmatter ?? {}, ref.path));
      mapNotebookExportNoteLinks(ref.privateText, target => { artifacts.push({ ownerPath: ref.path, path: target }); return undefined; });
      try {
        artifacts.push(...privateEmbeddedArtifactReferences(ref.path, ref.privateText, resolve, files).filter(artifact => artifact.path));
        visitNotebookExportReviewedSources(ref.privateText, ref.path, (_path, kind, revision, size) => {
          if (kind === "binary" && /^sha256:[a-f0-9]{64}$/i.test(revision ?? "")) {
            this.digests.set(revision!.slice(7).toLowerCase(), size!);
            if (size !== undefined) this.frozenSizes.add(size);
          }
        });
      } catch (error) {
        // An excluded unreadable review supplies no frozen digest. Public
        // projection still validates its own review evidence independently.
        if (!(error instanceof NotebookExportPrivacyError) || !isManagedExportPath(ref.path)) throw error;
      }
    }
    for (const artifact of artifacts) {
      const target = artifact.path ?? artifact.filename ?? artifact.name;
      if (!target) continue;
      for (const path of resolveEmbeddedArtifactPath(target, artifact.ownerPath, resolve, files).paths) {
        if (!/\.md$/i.test(path)) this.paths.add(path);
      }
    }
  }
  private digest(path: string, bytes: ArrayBuffer | Uint8Array): string | undefined {
    return bytes.byteLength <= MAX_ABIF_ARTIFACT_BYTES && isExportTrace(path, bytes) ? sha256HexFromBytes(bytes) : undefined;
  }
  private candidates(size: number): F[] {
    return size <= MAX_ABIF_ARTIFACT_BYTES ? this.files.filter(file => {
      const reportedSize = file.bytes?.byteLength ?? file.stat?.size;
      return this.paths.has(file.path) && (reportedSize === size || !reportedSize);
    }) : [];
  }
  async build(read: TraceReader<F>, previous: Record<string, string> = {}): Promise<this> {
    // Initial indexing reads no binaries; only previously compared sources need a CAS recheck.
    this.read = read;
    // An omitted candidate still participates in the non-bridge snapshot CAS.
    for (const path of Object.keys(previous)) {
      if (!this.paths.has(path)) continue;
      const file = this.files.find(file => file.path === path);
      if (!file || (file.bytes?.byteLength ?? file.stat?.size ?? 0) > MAX_ABIF_ARTIFACT_BYTES) continue;
      const digest = this.digest(path, file.bytes ?? await read(file));
      if (digest) this.revisions[path] = `sha256:${digest}`;
    }
    return this;
  }
  matches(path: string, bytes: ArrayBuffer | Uint8Array): boolean {
    const candidates = this.candidates(bytes.byteLength).filter(file => file.bytes);
    if (!candidates.length && !this.frozenSizes.has(bytes.byteLength)) return false;
    const digest = this.digest(path, bytes);
    if (!digest) return false;
    for (const file of candidates) {
      const owned = this.digest(file.path, file.bytes!);
      if (owned) { this.digests.set(owned, file.bytes!.byteLength); this.frozenSizes.add(file.bytes!.byteLength); }
    }
    return this.digests.has(digest);
  }
  async matchesRevision(revision: string, size: number): Promise<boolean> {
    if (size > MAX_ABIF_ARTIFACT_BYTES) return false;
    const digest = revision.slice(7).toLowerCase();
    if (this.digests.has(digest)) return true;
    // No path/stat cache: a same-size, same-mtime replacement must be rehashed.
    for (const file of this.candidates(size)) {
      const bytes = file.bytes ?? await this.read!(file);
      const owned = this.digest(file.path, bytes);
      if (owned) {
        this.revisions[file.path] = `sha256:${owned}`;
        if (owned === digest) return true;
      }
    }
    return false;
  }
  async matchesCurrent(path: string, bytes: ArrayBuffer | Uint8Array): Promise<boolean> {
    if (!this.candidates(bytes.byteLength).length && !this.frozenSizes.has(bytes.byteLength)) return false;
    const digest = this.digest(path, bytes);
    return !!digest && this.matchesRevision(`sha256:${digest}`, bytes.byteLength);
  }
  async matchesFile(file: F, read: TraceReader<F>): Promise<boolean> {
    if (!this.paths.size && !this.digests.size) return false;
    return this.matchesCurrent(file.path, await read(file));
  }
}
