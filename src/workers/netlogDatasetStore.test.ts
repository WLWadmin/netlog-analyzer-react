import { createNetlogDatasetStore } from './netlogDatasetStore';

describe('createNetlogDatasetStore', () => {
  it('defers only the leased target, rejects new borrowers and returns a lease idempotently', () => {
    const store = createNetlogDatasetStore();
    const a = store.importFile(new File(['{"events":[]}'], 'a.json'));
    const b = store.importFile(new File(['{"events":[]}'], 'b.json'));
    const originalA = store.get(a.analysisId);
    const returnA = store.borrow(a.analysisId, 'A-query');
    const returnB = store.borrow(b.analysisId, 'B-query');
    expect(returnA).toBeDefined();
    expect(returnB).toBeDefined();
    expect(store.borrow(a.analysisId, 'A-query')).toBeUndefined();
    expect(store.release(b.analysisId)).toBe(false);
    expect(store.isReleaseRequested(b.analysisId)).toBe(true);
    expect(store.borrow(b.analysisId, 'new-query')).toBeUndefined();
    expect(store.get(b.analysisId)).toBeUndefined();
    expect(store.get(a.analysisId)).toBe(originalA);
    expect(store.activeLeaseCount(a.analysisId)).toBe(1);
    returnB?.();
    returnB?.();
    expect(store.activeLeaseCount(b.analysisId)).toBe(0);
    expect(store.isReleaseRequested(b.analysisId)).toBe(false);
    expect(store.release(b.analysisId)).toBe(false);
    expect(store.size()).toBe(1);
    expect(store.get(a.analysisId)).toBe(originalA);
    returnA?.();
    expect(store.activeLeaseCount(a.analysisId)).toBe(0);
    expect(store.release(a.analysisId)).toBe(true);
    expect(store.borrow(a.analysisId, 'old-cursor')).toBeUndefined();
  });
  it('导入文件后返回 analysisId 并可按 ID 取回', () => {
    const store = createNetlogDatasetStore();
    const file = new File(['{"events":[]}'], 'large-netlog.json', { type: 'application/json' });

    const meta = store.importFile(file, {
      count: 0,
      time: [],
      typeId: [],
      sourceTypeId: [],
      sourceId: [],
      phase: [],
      flags: [],
      byteStart: [],
      byteEnd: [],
    });

    expect(meta.analysisId).toMatch(/^netlog-dataset-/);
    expect(meta.fileName).toBe('large-netlog.json');
    expect(meta.fileSize).toBe(file.size);
    expect(meta.status).toBe('ready');
    expect(meta.eventCount).toBe(0);
    expect(store.get(meta.analysisId)?.file).toBe(file);
    expect(store.get(meta.analysisId)?.eventIndex?.count).toBe(0);
    expect(store.size()).toBe(1);
  });

  it('保存 Reporting/NEL state', () => {
    const store = createNetlogDatasetStore();
    const file = new File(['{"events":[]}'], 'reporting-netlog.json', { type: 'application/json' });
    const reportingState = {
      endpoints: [],
      events: [],
      impactSummaries: [],
      eventCount: 1,
      endpointCount: 0,
      queuedCount: 0,
      uploadCount: 0,
      successCount: 0,
      failureCount: 0,
      cacheCount: 0,
      requestScopedCandidateCount: 0,
      evidenceGaps: [],
    };

    const meta = store.importFile(
      file,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      reportingState
    );

    expect(store.get(meta.analysisId)?.reportingState).toBe(reportingState);
  });

  it('保存 Timeline、Modules 和 Prerender state', () => {
    const store = createNetlogDatasetStore();
    const file = new File(['{"events":[]}'], 'parity-netlog.json', { type: 'application/json' });
    const timelineState = {
      timeCoverage: { timedEventCount: 0, untimedEventCount: 0 },
      timeRange: { start: 0, end: 0, duration: 0, available: false },
      bucketSizeMs: 1,
      buckets: [],
      topEventTypes: [],
      topSourceTypes: [],
      sourceActivity: [],
      notableEvents: [],
      evidenceGaps: [],
    };
    const modulesState = { modules: [], events: [], eventCount: 0, errorCount: 0, evidenceGaps: [] };
    const prerenderState = {
      activities: [],
      events: [],
      impactSummaries: [],
      eventCount: 0,
      prerenderCount: 0,
      prefetchCount: 0,
      preconnectCount: 0,
      predictionCount: 0,
      speculationCount: 0,
      errorCount: 0,
      requestScopedCandidateCount: 0,
      evidenceGaps: [],
    };

    const meta = store.importFile(
      file,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      timelineState,
      modulesState,
      prerenderState
    );

    expect(store.get(meta.analysisId)?.timelineState).toBe(timelineState);
    expect(store.get(meta.analysisId)?.modulesState).toBe(modulesState);
    expect(store.get(meta.analysisId)?.prerenderState).toBe(prerenderState);
  });

  it('支持释放单个 dataset 和全部 dataset', () => {
    const store = createNetlogDatasetStore();
    const first = store.importFile(new File(['{}'], 'a.json'));
    store.importFile(new File(['{}'], 'b.json'));

    expect(store.release(first.analysisId)).toBe(true);
    expect(store.size()).toBe(1);
    expect(store.releaseAll()).toBe(1);
    expect(store.size()).toBe(0);
  });
});
