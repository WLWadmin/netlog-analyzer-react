import type { CompactEventIndex } from './netlogDatasetIndexer';
import type { DnsIpEvidenceSummary } from '../diagnosis/ipEvidence';
import type { DataLoadedView, DnsStateView, ProxyStateView, QuicStateView, Http2StateView, SocketsStateView, CacheStateView, AltSvcStateView, StreamPoolStateView, ReportingStateView, TimelineStateView, ModulesStateView, PrerenderStateView } from './netlogDatasetViews';

export interface NetlogDatasetMeta {
  analysisId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  importedAt: number;
  status: 'ready';
  eventCount?: number;
}

export interface NetlogDataset {
  analysisId: string;
  file: File;
  meta: NetlogDatasetMeta;
  eventIndex?: CompactEventIndex;
  endpointEvidence?: DnsIpEvidenceSummary;
  dataLoaded?: DataLoadedView;
  dnsState?: DnsStateView;
  proxyState?: ProxyStateView;
  quicState?: QuicStateView;
  http2State?: Http2StateView;
  socketsState?: SocketsStateView;
  cacheState?: CacheStateView;
  altSvcState?: AltSvcStateView;
  streamPoolState?: StreamPoolStateView;
  reportingState?: ReportingStateView;
  timelineState?: TimelineStateView;
  modulesState?: ModulesStateView;
  prerenderState?: PrerenderStateView;
}

export interface NetlogDatasetStore {
  importFile(
    file: File,
    eventIndex?: CompactEventIndex,
    endpointEvidence?: DnsIpEvidenceSummary,
    dataLoaded?: DataLoadedView,
    dnsState?: DnsStateView,
    proxyState?: ProxyStateView,
    quicState?: QuicStateView,
    http2State?: Http2StateView,
    socketsState?: SocketsStateView,
    cacheState?: CacheStateView,
    altSvcState?: AltSvcStateView,
    streamPoolState?: StreamPoolStateView,
    reportingState?: ReportingStateView,
    timelineState?: TimelineStateView,
    modulesState?: ModulesStateView,
    prerenderState?: PrerenderStateView
  ): NetlogDatasetMeta;
  get(analysisId: string): NetlogDataset | undefined;
  /** A Worker query holds this lease until its async reads settle. */
  borrow(analysisId: string, borrowerId: string): (() => void) | undefined;
  activeLeaseCount(analysisId: string): number;
  isReleaseRequested(analysisId: string): boolean;
  release(analysisId: string): boolean;
  releaseAll(): number;
  size(): number;
}

export function createNetlogDatasetStore(): NetlogDatasetStore {
  let counter = 0;
  const instanceId = Math.random().toString(36).slice(2);
  const datasets = new Map<string, NetlogDataset>();
  const borrowers = new Map<string, Set<string>>();
  const releaseRequested = new Set<string>();

  const importFile = (
    file: File,
    eventIndex?: CompactEventIndex,
    endpointEvidence?: DnsIpEvidenceSummary,
    dataLoaded?: DataLoadedView,
    dnsState?: DnsStateView,
    proxyState?: ProxyStateView,
    quicState?: QuicStateView,
    http2State?: Http2StateView,
    socketsState?: SocketsStateView,
    cacheState?: CacheStateView,
    altSvcState?: AltSvcStateView,
    streamPoolState?: StreamPoolStateView,
    reportingState?: ReportingStateView,
    timelineState?: TimelineStateView,
    modulesState?: ModulesStateView,
    prerenderState?: PrerenderStateView
  ): NetlogDatasetMeta => {
    counter += 1;
    const analysisId = `netlog-dataset-${Date.now()}-${instanceId}-${counter}`;
    const meta: NetlogDatasetMeta = {
      analysisId,
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type || 'application/json',
      importedAt: Date.now(),
      status: 'ready',
      eventCount: eventIndex?.count,
    };
    datasets.set(analysisId, { analysisId, file, meta, eventIndex, endpointEvidence, dataLoaded, dnsState, proxyState, quicState, http2State, socketsState, cacheState, altSvcState, streamPoolState, reportingState, timelineState, modulesState, prerenderState });
    return meta;
  };

  return {
    importFile,
    get: (analysisId) => releaseRequested.has(analysisId) ? undefined : datasets.get(analysisId),
    borrow: (analysisId, borrowerId) => {
      if (!datasets.has(analysisId) || releaseRequested.has(analysisId)) return undefined;
      const leases = borrowers.get(analysisId) ?? new Set<string>();
      if (leases.has(borrowerId)) return undefined;
      leases.add(borrowerId);
      borrowers.set(analysisId, leases);
      let returned = false;
      return () => {
        if (returned) return;
        returned = true;
        leases.delete(borrowerId);
        if (leases.size === 0) {
          borrowers.delete(analysisId);
          if (releaseRequested.delete(analysisId)) datasets.delete(analysisId);
        }
      };
    },
    activeLeaseCount: analysisId => borrowers.get(analysisId)?.size ?? 0,
    isReleaseRequested: analysisId => releaseRequested.has(analysisId),
    release: analysisId => {
      if ((borrowers.get(analysisId)?.size ?? 0) > 0) {
        releaseRequested.add(analysisId);
        return false;
      }
      releaseRequested.delete(analysisId);
      return datasets.delete(analysisId);
    },
    releaseAll: () => {
      let count = 0;
      for (const analysisId of datasets.keys()) {
        if ((borrowers.get(analysisId)?.size ?? 0) > 0) releaseRequested.add(analysisId);
        else {
          datasets.delete(analysisId);
          count += 1;
        }
      }
      return count;
    },
    size: () => datasets.size,
  };
}
