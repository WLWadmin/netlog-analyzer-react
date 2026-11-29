/** Page-local identity, independent of names, URLs and parser-local IDs. */
export interface FileIdentity {
  fileKey: string;
  fileRevision: number;
}

const identities = new WeakMap<object, FileIdentity>();
const localFiles = new WeakMap<File, FileIdentity>();
let nextFile = 0;

export function bindFileIdentity(result: object, identity: FileIdentity): void {
  identities.set(result, identity);
}

/** Publish a main-thread parse using the actual File object when available. */
export function bindLocalFileIdentity(result: object, file?: File): void {
  if (identities.has(result) || !file) return;
  const previous = localFiles.get(file);
  const identity = { fileKey: previous?.fileKey ?? `local-file-${++nextFile}`, fileRevision: (previous?.fileRevision ?? 0) + 1 };
  localFiles.set(file, identity);
  identities.set(result, identity);
}

export function getFileIdentity(result: object): FileIdentity {
  let identity = identities.get(result);
  if (!identity) {
    identity = { fileKey: `local-file-${++nextFile}`, fileRevision: 1 };
    identities.set(result, identity);
  }
  return identity;
}

export function sameFileIdentity(a?: FileIdentity, b?: FileIdentity): boolean {
  return a?.fileKey === b?.fileKey && a?.fileRevision === b?.fileRevision;
}
