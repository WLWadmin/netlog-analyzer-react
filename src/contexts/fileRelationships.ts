import type { HarAnalysisResult } from '../harParser';
import type { AnalysisResult } from '../parsers/netlog';
import { getFileIdentity, sameFileIdentity, type FileIdentity } from './fileIdentity';
import type { NavigationIntent } from './NavigationContext';

interface SourceOwner {
  sessionId: string;
  name: string;
  identity: FileIdentity;
  navigate: (intent: NavigationIntent) => void;
  back: () => void;
  /** Reopen this report's saved view without adding evidence-navigation history. */
  openReport?: () => void;
}

/** Relationships borrow accepted results. Only the original session releases resources. */
export type RelationshipSource = SourceOwner & (
  { type: 'har'; result: HarAnalysisResult } |
  { type: 'netlog'; result: AnalysisResult }
);

export function relationshipSourceKey(source: RelationshipSource): string {
  return `${source.sessionId}:${source.type}:${source.identity.fileKey}:${source.identity.fileRevision}`;
}

export function isRelationshipSourceCurrent(source: RelationshipSource, sources: RelationshipSource[]): boolean {
  return sameFileIdentity(source.identity, getFileIdentity(source.result))
    && sources.some(current => current.sessionId === source.sessionId && current.type === source.type
      && current.result === source.result && sameFileIdentity(current.identity, source.identity));
}
