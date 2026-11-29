import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  DiagnosisFinding,
  TraceDiagnosis,
} from '../../../diagnosis/trace';
import type { TraceWorkbenchClient } from '../../../workbench/client';
import type { WorkbenchInsight } from '../../../workbench/crossSourceProtocol';
import type { WorkbenchEventDetailDto } from '../../../workbench/protocol';
import {
  isTraceCrossSourceEnabled,
  isTraceExpertAnalysisEnabled,
  isTraceStage5Enabled,
  isTraceStage6Enabled,
} from '../../../workbench/featureFlag';
import { timelineEventOverlapsRange } from '../../../workbench/timelineGeometry';
import { TimelineInteractionStore } from '../../../workbench/timelineInteractionStore';
import {
  isCoreTimelineTrackId,
  TIMELINE_TRACKS,
} from '../../../workbench/timelineTracks';
import ScreenshotFilmstrip from './ScreenshotFilmstrip';
import TimelineCanvas from './TimelineCanvas';
import ExpertAnalysisDrawer from './ExpertAnalysisDrawer';
import CrossSourcePanel from './CrossSourcePanel';
import CrossSourceEvidenceGraph from './CrossSourceEvidenceGraph';
import InsightNavigator from './InsightNavigator';
import TraceComparisonPanel from './TraceComparisonPanel';
import LayoutShiftPanel from './LayoutShiftPanel';
import AnimationCompositionPanel from './AnimationCompositionPanel';
import MemoryTrendPanel from './MemoryTrendPanel';
import GpuRasterPanel from './GpuRasterPanel';
import CustomQueryPanel from './CustomQueryPanel';
import TrackPluginPanel, {
  type TrackPluginOverlay,
} from './TrackPluginPanel';

interface TraceTimelineWorkbenchProps {
  client: TraceWorkbenchClient;
  diagnoses: TraceDiagnosis[];
  findings?: DiagnosisFinding[];
}

function timelineIdFromEvidence(evidenceId: string): string | undefined {
  const match = /^trace:event:(0|[1-9]\d*)$/.exec(evidenceId);
  return match ? `trace:timeline:${match[1]}` : undefined;
}

function focusedRange(detail: WorkbenchEventDetailDto) {
  const duration = Math.max(detail.durationUs, 50_000);
  const padding = duration * 2;
  return {
    startUs: detail.startUs - padding,
    endUs: detail.startUs + detail.durationUs + padding,
  };
}

export function subscribeToSelectedEventChanges(
  store: TimelineInteractionStore,
  onChange: (selectedEventId: string | undefined) => void,
) {
  let selectedEventId = store.getSnapshot().selectedEventId;
  return store.subscribe(() => {
    const nextSelectedEventId = store.getSnapshot().selectedEventId;
    if (selectedEventId === nextSelectedEventId) return;
    selectedEventId = nextSelectedEventId;
    onChange(nextSelectedEventId);
  });
}

function insightRange(insight: WorkbenchInsight) {
  const duration = Math.max(
    insight.timeRange.endUs - insight.timeRange.startUs,
    50_000,
  );
  return {
    startUs: insight.timeRange.startUs - duration,
    endUs: insight.timeRange.endUs + duration,
  };
}

const PAGE_STATE_LABELS: Record<string, string> = {
  ready: '可交互',
  degraded: '部分能力不可用',
  'empty-range': '当前范围无事件',
  'query-error': '当前范围更新失败',
  'fatal-worker-error': '分析会话已失败',
  releasing: '正在释放资源',
  released: '资源已释放',
};

const DIAGNOSIS_CONFIDENCE_LABELS: Record<TraceDiagnosis['confidence'], string> = {
  confirmed: '已确认',
  high: '高置信',
  medium: '中等置信',
  observation: '观察项',
};

const DIAGNOSIS_CATEGORY_LABELS: Record<TraceDiagnosis['category'], string> = {
  quality: '采集质量',
  network: '网络',
  'main-thread': '主线程',
  interaction: '交互',
  rendering: '渲染',
  loading: '加载',
  security: '安全',
};

const ATTRIBUTION_LABELS: Record<DiagnosisFinding['attributionLevel'], string> = {
  confirmed: '已确认归因',
  'highly-correlated': '高度相关',
  'possible-contributor': '可能贡献',
  observation: '观察项',
  insufficient: '证据不足',
};

const CAPABILITY_LABELS: Record<string, string> = {
  'cpu-profile': 'CPU 调用栈',
  network: '网络',
  rendering: '渲染',
  interactions: '交互',
  frames: '帧',
  screenshots: '截图',
};

const ADVANCED_TOPICS = [
  { id: 'layout', label: '布局偏移' },
  { id: 'animation', label: '动画' },
  { id: 'memory', label: '内存' },
  { id: 'gpu', label: 'GPU / Raster' },
  { id: 'query', label: '自定义查询' },
  { id: 'plugin', label: '临时轨道' },
] as const;
type AdvancedTopic = typeof ADVANCED_TOPICS[number]['id'];

const TraceTimelineWorkbench: React.FC<TraceTimelineWorkbenchProps> = ({
  client,
  diagnoses,
  findings = [],
}) => {
  const clientSnapshot = useSyncExternalStore(
    client.subscribe.bind(client),
    client.getSnapshot.bind(client),
    client.getSnapshot.bind(client),
  );
  const retainedSession = useRef(clientSnapshot.session);
  const session = clientSnapshot.session ?? retainedSession.current;
  if (!session) throw new Error('Timeline Workbench requires a ready session');
  const store = useMemo(
    () => new TimelineInteractionStore(session.range),
    [session.range],
  );
  const findingsById = useMemo(
    () => new Map(findings.map(finding => [finding.id, finding])),
    [findings],
  );
  const interaction = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [querying, setQuerying] = useState(false);
  const [viewportRetry, setViewportRetry] = useState(0);
  const [closing, setClosing] = useState(false);
  const [viewportError, setViewportError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [selectionError, setSelectionError] = useState('');
  const [evidenceError, setEvidenceError] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detailsInvalidated, setDetailsInvalidated] = useState(false);
  const [narrowDetail, setNarrowDetail] = useState(() => (
    typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 1024px)').matches
  ));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedTopic, setAdvancedTopic] = useState<AdvancedTopic>('layout');
  const [queryOpened, setQueryOpened] = useState(false);
  const [pluginOpened, setPluginOpened] = useState(false);
  const [pluginOverlays, setPluginOverlays] = useState<TrackPluginOverlay[]>([]);
  const expertAnalysisEnabled = isTraceExpertAnalysisEnabled();
  const crossSourceEnabled = isTraceCrossSourceEnabled();
  const stage5Enabled = isTraceStage5Enabled();
  const stage6Enabled = isTraceStage6Enabled();
  const advancedRange = interaction.selection ?? interaction.viewport;
  const returnFocus = useRef<Array<
    HTMLElement | { evidenceEntityId: string } | null
  >>([]);
  const pendingEvidenceFocus = useRef<string | undefined>(undefined);
  const mainRef = useRef<HTMLElement>(null);
  const analysisDrawerRef = useRef<HTMLElement>(null);
  const drawerWasOpen = useRef(false);
  const detailRevision = useRef(0);
  const evidenceRevision = useRef(0);
  const [detailOwnerEventId, setDetailOwnerEventId] = useState<string | null>(null);
  const [evidenceOwnerEventId, setEvidenceOwnerEventId] = useState<string | null>(null);
  const evidenceSelectionEventId = useRef(interaction.selectedEventId);
  const focusAdvancedRange = (range: { startUs: number; endUs: number }) => {
    const duration = Math.max(range.endUs - range.startUs, 50_000);
    store.navigateTo({
      viewport: {
        startUs: range.startUs - duration,
        endUs: range.endUs + duration,
      },
    }, {
      drawerOpen,
      scrollTop: mainRef.current?.scrollTop ?? 0,
    });
    store.setSelection(range);
  };

  useEffect(() => {
    const entityId = pendingEvidenceFocus.current;
    if (!entityId) return;
    const target = [...document.querySelectorAll<HTMLButtonElement>(
      '[data-evidence-entity-id]',
    )].find(button => button.dataset.evidenceEntityId === entityId);
    (target ?? document.querySelector<HTMLElement>('.trace-evidence-graph'))?.focus();
    pendingEvidenceFocus.current = undefined;
  }, [clientSnapshot.evidenceGraph]);

  useEffect(() => subscribeToSelectedEventChanges(store, selectedEventId => {
    evidenceSelectionEventId.current = selectedEventId;
    detailRevision.current += 1;
    evidenceRevision.current += 1;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
  }), [store]);

  useLayoutEffect(() => {
    detailRevision.current += 1;
    evidenceRevision.current += 1;
    evidenceSelectionEventId.current = store.getSnapshot().selectedEventId;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
    setDetailsInvalidated(false);
    setDrawerOpen(false);
  }, [client, session.sessionId, session.sessionRevision, store]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mediaQuery = window.matchMedia('(max-width: 1024px)');
    const update = () => setNarrowDetail(mediaQuery.matches);
    update();
    mediaQuery.addEventListener?.('change', update);
    return () => mediaQuery.removeEventListener?.('change', update);
  }, []);

  useEffect(() => {
    if (!drawerWasOpen.current && drawerOpen) {
      window.setTimeout(() => analysisDrawerRef.current?.focus(), 0);
    }
    drawerWasOpen.current = drawerOpen;
  }, [drawerOpen]);

  useEffect(() => {
    let disposed = false;
    let requestSequence = 0;
    let lastStart = Number.NaN;
    let lastEnd = Number.NaN;
    const queryCurrentViewport = async (force = false) => {
      const { viewport } = store.getSnapshot();
      if (
        !force
        && viewport.startUs === lastStart
        && viewport.endUs === lastEnd
      ) return;
      lastStart = viewport.startUs;
      lastEnd = viewport.endUs;
      const sequence = ++requestSequence;
      const loadingTimer = window.setTimeout(() => {
        if (!disposed && sequence === requestSequence) setQuerying(true);
      }, 300);
      setViewportError('');
      try {
        await client.queryViewport(viewport, 2_000, true);
      } catch {
        if (!disposed && sequence === requestSequence) {
          setViewportError('当前范围查询失败，已保留最后稳定画面。');
        }
      } finally {
        window.clearTimeout(loadingTimer);
        if (!disposed && sequence === requestSequence) setQuerying(false);
      }
    };
    void queryCurrentViewport(viewportRetry > 0);
    const unsubscribe = store.subscribe(() => {
      void queryCurrentViewport();
    });
    return () => {
      disposed = true;
      requestSequence += 1;
      unsubscribe();
    };
  }, [client, store, viewportRetry]);

  useEffect(() => {
    let disposed = false;
    let lastSelectionKey = '';
    let requestSequence = 0;
    const querySelection = () => {
      const selection = store.getSnapshot().selection;
      const key = selection ? `${selection.startUs}:${selection.endUs}` : '';
      if (!selection || key === lastSelectionKey) return;
      lastSelectionKey = key;
      const sequence = ++requestSequence;
      setSelectionError('');
      void client.querySelection(selection).then(response => {
        if (
          !disposed
          && sequence === requestSequence
          && response?.type === 'structured-error'
        ) {
          setSelectionError('选区统计失败，当前时间轴与事件详情仍可使用。');
        }
      }).catch(() => {
        if (!disposed && sequence === requestSequence) {
          setSelectionError('选区统计失败，当前时间轴与事件详情仍可使用。');
        }
      });
    };
    querySelection();
    const unsubscribe = store.subscribe(querySelection);
    return () => {
      disposed = true;
      requestSequence += 1;
      unsubscribe();
    };
  }, [client, store]);

  const coreTracks = useMemo(() => TIMELINE_TRACKS.filter(track => {
    if (!isCoreTimelineTrackId(track.id)) return false;
    return (session.trackEventCounts[track.id] ?? 0) > 0
      && (
        track.capability === 'timeline-events'
        || session.capabilities.includes(track.capability)
      );
  }), [session.capabilities, session.trackEventCounts]);
  const visiblePluginOverlays = useMemo(
    () => pluginOverlays.filter(overlay => overlay.visible),
    [pluginOverlays],
  );
  const availableTracks = useMemo(() => [
    ...coreTracks,
    ...visiblePluginOverlays.map(overlay => ({
      id: overlay.trackId,
      label: overlay.label,
      capability: 'timeline-events' as const,
      description: '当前会话内的声明式白名单投影',
      matches: () => false,
      displayOrder: 200,
    })),
  ], [coreTracks, visiblePluginOverlays]);
  const pluginSourceEventIds = useMemo(() => new Map(
    visiblePluginOverlays.flatMap(overlay => overlay.events.map(event => [
      event.eventId,
      event.sourceEventId,
    ] as const)),
  ), [visiblePluginOverlays]);
  const viewportEvents = useMemo(
    () => clientSnapshot.viewport?.events ?? [],
    [clientSnapshot.viewport?.events],
  );
  const displayedRange = clientSnapshot.viewport?.range ?? interaction.viewport;
  const pluginEvents = useMemo(
    () => visiblePluginOverlays.flatMap(overlay => (
      overlay.range.startUs === displayedRange.startUs
      && overlay.range.endUs === displayedRange.endUs
        ? overlay.events.map(event => ({
            id: event.eventId,
            trackId: event.trackId,
            startUs: event.startUs,
            durationUs: event.durationUs,
            depth: 0,
            category: event.category,
            name: event.name,
            ...(event.status ? { status: event.status } : {}),
          }))
        : []
    )),
    [displayedRange.endUs, displayedRange.startUs, visiblePluginOverlays],
  );
  const events = useMemo(
    () => [...viewportEvents, ...pluginEvents],
    [pluginEvents, viewportEvents],
  );
  const rangeEvents = useMemo(
    () => events.filter(event => timelineEventOverlapsRange(event, displayedRange)),
    [displayedRange, events],
  );
  const activeTrackIds = useMemo(
    () => new Set<string>(availableTracks
      .filter(track => (
        !interaction.collapsedTrackIds.includes(track.id)
        && !interaction.hiddenTrackIds.includes(track.id)
      ))
      .map(track => track.id)),
    [
      availableTracks,
      interaction.collapsedTrackIds,
      interaction.hiddenTrackIds,
    ],
  );
  const displayedEvents = useMemo(
    () => rangeEvents.filter(event => activeTrackIds.has(event.trackId)),
    [activeTrackIds, rangeEvents],
  );
  const displayedPluginEventCount = useMemo(
    () => pluginEvents.filter(
      event => (
        activeTrackIds.has(event.trackId)
        && timelineEventOverlapsRange(event, displayedRange)
      ),
    ).length,
    [activeTrackIds, displayedRange, pluginEvents],
  );
  const viewportQueueStats = client.getQueueStats();
  const stableEvent = displayedEvents.find(
    event => event.id === interaction.selectedEventId,
  );
  const hoveredEvent = displayedEvents.find(
    event => event.id === interaction.hoveredEventId,
  );
  const pageState = closing
    ? 'releasing'
    : clientSnapshot.status === 'failed'
      ? 'fatal-worker-error'
      : clientSnapshot.status === 'released'
        ? 'released'
        : viewportError || clientSnapshot.queryErrors.viewport || clientSnapshot.lastError
          ? 'query-error'
          : clientSnapshot.viewport && rangeEvents.length === 0
            ? 'empty-range'
            : session.state === 'degraded'
              ? 'degraded'
              : 'ready';

  if (pageState === 'released') {
    return (
      <section
        className="trace-timeline-workbench is-released"
        aria-labelledby="trace-timeline-released-title"
        data-state="released"
      >
        <header className="trace-workbench-toolbar">
          <div>
            <span>PERFORMANCE WORKBENCH · TIMELINE MVP</span>
            <h2 id="trace-timeline-released-title">分析工作台资源已释放</h2>
            <p>Timeline、Canvas、截图 URL 和 Worker 会话已关闭。</p>
          </div>
          <span className="trace-workbench-state" role="status">资源已释放</span>
        </header>
      </section>
    );
  }

  const openDetail = async (
    sourceEventId: string,
    selectedEventId = sourceEventId,
  ) => {
    if (closing || detailsInvalidated) return;
    const revision = ++detailRevision.current;
    evidenceRevision.current += 1;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
    setDetailError('');
    try {
      const response = await client.queryEventDetail(sourceEventId);
      if (revision !== detailRevision.current) return;
      if (
        response?.type === 'event-detail-result'
        && response.detail.id === sourceEventId
      ) {
        store.saveHistory({
          drawerOpen,
          scrollTop: mainRef.current?.scrollTop ?? 0,
        });
        returnFocus.current.push(
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null,
        );
        store.selectEvent(selectedEventId);
        setDetailOwnerEventId(selectedEventId);
        setDrawerOpen(true);
      } else if (response?.type === 'structured-error') {
        setDetailError('事件详情查询失败，Timeline 当前范围保持不变。');
      }
    } catch {
      if (revision === detailRevision.current) {
        setDetailError('事件详情查询失败，Timeline 当前范围保持不变。');
      }
    }
  };
  const openTimelineDetail = (eventId: string) => openDetail(
    pluginSourceEventIds.get(eventId) ?? eventId,
    eventId,
  );

  const navigateDiagnosis = async (diagnosis: TraceDiagnosis) => {
    if (closing || detailsInvalidated) return;
    const eventId = diagnosis.evidenceIds
      .map(timelineIdFromEvidence)
      .find((value): value is string => value !== undefined);
    if (!eventId) {
      setDetailError('该诊断没有可定位的 Trace 事件。请在报告证据页复核。');
      return;
    }
    const focus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const revision = ++detailRevision.current;
    evidenceRevision.current += 1;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
    setDetailError('');
    try {
      const response = await client.queryEventDetail(eventId);
      if (revision !== detailRevision.current) return;
      if (response?.type !== 'event-detail-result' || response.detail.id !== eventId) {
        setDetailError('诊断关联事件当前不可用。请返回报告证据页复核。');
        return;
      }
      store.navigateTo({
        viewport: focusedRange(response.detail),
        selectedEventId: eventId,
      }, {
        drawerOpen,
        scrollTop: mainRef.current?.scrollTop ?? 0,
      });
      store.setCursor(response.detail.startUs);
      setDetailOwnerEventId(eventId);
      returnFocus.current.push(focus);
      setDrawerOpen(true);
    } catch {
      if (revision === detailRevision.current) {
        setDetailError('诊断跳转失败，已保留当前视口。');
      }
    }
  };

  const restorePrevious = () => {
    detailRevision.current += 1;
    evidenceRevision.current += 1;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
    const previous = store.restorePrevious();
    if (!previous) return;
    setDetailError('');
    setEvidenceError('');
    setDrawerOpen(previous.drawerOpen);
    const focus = returnFocus.current.pop();
    if (focus && !(focus instanceof HTMLElement)) {
      pendingEvidenceFocus.current = focus.evidenceEntityId;
    }
    requestAnimationFrame(() => {
      if (mainRef.current) mainRef.current.scrollTop = previous.scrollTop;
      const target = focus instanceof HTMLElement && focus.isConnected ? focus : mainRef.current;
      target?.focus({ preventScroll: true });
    });
  };

  const closeDetail = () => {
    detailRevision.current += 1;
    evidenceRevision.current += 1;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
    let oldestPrevious: ReturnType<TimelineInteractionStore['restorePrevious']> = undefined;
    while (store.hasHistory()) {
      oldestPrevious = store.restorePrevious();
    }
    setDetailError('');
    setEvidenceError('');
    setDrawerOpen(false);
    if (!oldestPrevious) store.selectEvent(undefined);
    const focus = returnFocus.current.find(item => item instanceof HTMLElement);
    returnFocus.current = [];
    requestAnimationFrame(() => {
      if (oldestPrevious && mainRef.current) {
        mainRef.current.scrollTop = oldestPrevious.scrollTop;
      }
      const target = focus instanceof HTMLElement && focus.isConnected ? focus : mainRef.current;
      target?.focus({ preventScroll: true });
    });
  };

  const queryEvidence = async () => {
    const eventId = interaction.selectedEventId;
    const eventDetail = clientSnapshot.eventDetail?.detail;
    const evidenceId = detailOwnerEventId === eventId
      ? eventDetail?.evidenceIds[0]
      : undefined;
    if (!evidenceId) {
      setEvidenceError('当前事件没有可公开查询的原始证据引用。');
      return;
    }
    const revision = ++evidenceRevision.current;
    setEvidenceError('');
    try {
      const response = await client.queryEvidence(evidenceId);
      if (revision !== evidenceRevision.current) return;
      if (response?.type === 'structured-error') {
        setEvidenceError('原始证据详情查询失败，事件详情仍可使用。');
      } else if (response?.type === 'evidence-result') {
        setEvidenceOwnerEventId(eventId ?? null);
      }
    } catch {
      if (revision === evidenceRevision.current) {
        setEvidenceError('原始证据详情查询失败，事件详情仍可使用。');
      }
    }
  };

  const close = async () => {
    detailRevision.current += 1;
    evidenceRevision.current += 1;
    setDetailOwnerEventId(null);
    setEvidenceOwnerEventId(null);
    setDetailsInvalidated(true);
    setDrawerOpen(false);
    setClosing(true);
    try {
      await client.close();
    } catch {
      setViewportError('关闭回执未返回，Worker 已执行本地释放。');
    } finally {
      setClosing(false);
    }
  };

  return (
    <section
      className={`trace-timeline-workbench is-${pageState}`}
      aria-labelledby="trace-timeline-workbench-title"
      data-state={pageState}
    >
      <a className="trace-workbench-skip-link" href="#trace-timeline-canvas-region">
        跳到时间轴
      </a>
      <a className="trace-workbench-skip-link" href="#trace-analysis-drawer">
        跳到当前详情
      </a>
      <header className="trace-workbench-toolbar">
        <div>
          <span>PERFORMANCE WORKBENCH · TIMELINE MVP</span>
          <h2 id="trace-timeline-workbench-title">Performance Timeline</h2>
          <p>
            会话 {session.sessionId} · Revision {session.sessionRevision}
            {' · '}{session.eventCount.toLocaleString()} 个索引事件
          </p>
        </div>
        <div className="trace-workbench-toolbar-actions">
          <span className="trace-workbench-state" role="status" aria-live="polite">
            {PAGE_STATE_LABELS[pageState] ?? pageState}
            {querying ? ' · 正在更新当前范围' : ''}
          </span>
          <button type="button" onClick={close} disabled={closing}>关闭工作台</button>
        </div>
      </header>

      {crossSourceEnabled && <CrossSourcePanel client={client} />}

      <div className="trace-timeline-layout">
        <aside className="trace-insight-navigator" aria-label="诊断与时间范围导航">
          <h3>诊断观察</h3>
          <p>定位仅基于当前 Trace 录制窗口，不升级为跨层根因。</p>
          {diagnoses.length === 0 ? (
            <p>当前没有可定位诊断。可直接检查时间轴事件。</p>
          ) : (
            <ul>
              {diagnoses.slice(0, 8).map(diagnosis => {
                const finding = findingsById.get(`finding:${diagnosis.id}`);
                return (
                  <li key={diagnosis.id}>
                    <button
                      type="button"
                      aria-label={`定位诊断：${diagnosis.title}`}
                      onClick={() => navigateDiagnosis(diagnosis)}
                    >
                      <strong>{diagnosis.title}</strong>
                      <span>
                        {DIAGNOSIS_CONFIDENCE_LABELS[diagnosis.confidence]}
                        {' · '}{DIAGNOSIS_CATEGORY_LABELS[diagnosis.category]}
                        {finding
                          ? ` · ${ATTRIBUTION_LABELS[finding.attributionLevel]}`
                          : ''}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {stage5Enabled && (
            <InsightNavigator
              client={client}
              store={store}
              onNavigate={insight => {
                returnFocus.current.push(
                  document.activeElement instanceof HTMLElement
                    ? document.activeElement
                    : null,
                );
                store.navigateTo({
                  viewport: insightRange(insight),
                }, {
                  drawerOpen,
                  scrollTop: mainRef.current?.scrollTop ?? 0,
                });
                const evidenceEntityId = insight.evidenceNodeIds[0]?.replace(/^node:/, '');
                if (evidenceEntityId) store.highlightEntity(evidenceEntityId);
              }}
            />
          )}
        </aside>

        <main className={`trace-timeline-main${drawerOpen || interaction.selection || expertAnalysisEnabled ? ' has-analysis-detail' : ''}`} ref={mainRef} tabIndex={-1} aria-label="Trace Timeline 工作区">
          {session.missingCapabilities.length > 0 && (
            <section className="trace-workbench-limitations" aria-labelledby="trace-missing-capabilities">
              <h3 id="trace-missing-capabilities">能力缺失</h3>
              <ul>
                {session.missingCapabilities.map(item => (
                  <li key={item.capability}>
                    {CAPABILITY_LABELS[item.capability] ?? item.capability}
                    ：当前 Trace 未提供该类数据。相关轨道已隐藏，其他轨道仍可使用。
                  </li>
                ))}
              </ul>
            </section>
          )}

          {closing ? (
            <section className="trace-filmstrip is-unavailable" aria-label="截图胶片">
              <strong>截图胶片</strong>
              <p>正在停止播放并释放截图资源…</p>
            </section>
          ) : session.capabilities.includes('screenshots') ? (
            <ScreenshotFilmstrip
              client={client}
              screenshotCount={session.screenshotCount}
              captureRange={session.range}
              focusedTimestampUs={interaction.cursorUs
                ?? (interaction.selection
                  ? (interaction.selection.startUs + interaction.selection.endUs) / 2
                  : undefined)}
              hoveredTimestampUs={hoveredEvent?.startUs}
              onCursorTimestamp={timestampUs => store.setCursor(timestampUs)}
              onSelectTimestamp={timestampUs => {
                const duration = interaction.viewport.endUs - interaction.viewport.startUs;
                store.setCursor(timestampUs);
                store.setSelection({
                  startUs: timestampUs - 5_000,
                  endUs: timestampUs + 5_000,
                });
                store.setViewport({
                  startUs: timestampUs - duration / 2,
                  endUs: timestampUs + duration / 2,
                });
              }}
            />
          ) : (
            <section className="trace-filmstrip is-unavailable" aria-label="截图胶片">
              <strong>Screenshot Filmstrip</strong>
              <p>录制文件未包含截图能力。不会生成或推测历史画面。</p>
            </section>
          )}

          {stage6Enabled && (
            <section
              className="trace-advanced-suite"
              aria-labelledby="trace-advanced-suite-heading"
            >
              <header>
                <div>
                  <h3 id="trace-advanced-suite-heading">高级分析工具</h3>
                  <p>布局偏移、动画、内存、GPU、声明式查询与临时轨道按需加载。</p>
                </div>
                <button
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen(value => !value)}
                  type="button"
                >
                  {advancedOpen ? '收起高级分析' : '展开高级分析'}
                </button>
              </header>
              {advancedOpen ? (
                <div className="trace-advanced-suite-content">
                  <nav className="trace-analysis-tabs" aria-label="高级分析专题">
                    {ADVANCED_TOPICS.map(topic => (
                      <button
                        key={topic.id}
                        type="button"
                        aria-pressed={advancedTopic === topic.id}
                        onClick={() => {
                          setAdvancedTopic(topic.id);
                          if (topic.id === 'query') setQueryOpened(true);
                          if (topic.id === 'plugin') setPluginOpened(true);
                        }}
                      >
                        {topic.label}
                      </button>
                    ))}
                  </nav>
                  <p className="trace-advanced-scope">
                    点击上方按钮切换专题。当前分析{interaction.selection ? '所选区间' : '可见时间窗口'}：
                    {(advancedRange.startUs / 1_000).toFixed(2)}–{(advancedRange.endUs / 1_000).toFixed(2)} ms。
                    布局偏移、动画、内存和 GPU 需要录制文件包含对应事件；当前范围无数据不代表整个文件没有，也不能证明没有问题。
                  </p>
                  {advancedTopic === 'layout' && <LayoutShiftPanel
                    client={client}
                    range={advancedRange}
                    onFocusRange={focusAdvancedRange}
                  />}
                  {advancedTopic === 'animation' && <AnimationCompositionPanel
                    client={client}
                    range={advancedRange}
                    onFocusRange={focusAdvancedRange}
                  />}
                  {advancedTopic === 'memory' && <MemoryTrendPanel
                    client={client}
                    range={advancedRange}
                    onFocusRange={focusAdvancedRange}
                  />}
                  {advancedTopic === 'gpu' && <GpuRasterPanel
                    client={client}
                    range={advancedRange}
                    onFocusRange={focusAdvancedRange}
                  />}
                </div>
              ) : null}
              {/* Preserve query drafts and installed track ownership across topic switches.
                  Installed tracks follow the last stable Worker viewport. */}
              {queryOpened && (
                <div hidden={!advancedOpen || advancedTopic !== 'query'}>
                  <CustomQueryPanel
                    client={client}
                    range={advancedRange}
                    onFocusRange={focusAdvancedRange}
                    onOpenEvent={openDetail}
                  />
                </div>
              )}
              {pluginOpened && (
                <div hidden={!advancedOpen || advancedTopic !== 'plugin'}>
                  <TrackPluginPanel
                    client={client}
                    range={displayedRange}
                    onOverlaysChange={setPluginOverlays}
                  />
                </div>
              )}
            </section>
          )}

          <div id="trace-timeline-canvas-region">
            <TimelineCanvas
              events={displayedEvents}
              store={store}
              tracks={availableTracks}
              displayedViewport={displayedRange}
              onOpenDetail={openTimelineDetail}
              onEscape={() => {
                if (store.hasHistory()) restorePrevious();
                else {
                  setDrawerOpen(false);
                  store.selectEvent(undefined);
                }
              }}
            />
          </div>

          {clientSnapshot.viewport && (
            <p className="trace-result-note" role="status">
              当前稳定范围内返回 {viewportEvents.length} 个事件，共匹配
              {' '}{clientSnapshot.viewport.truncation.totalMatched} 个。
              {displayedPluginEventCount > 0
                ? ` 当前稳定画面另含 ${displayedPluginEventCount} 个临时轨道投影。`
                : ''}
              {' '}稳定范围：
              {(displayedRange.startUs / 1_000).toFixed(2)}–
              {(displayedRange.endUs / 1_000).toFixed(2)} ms。
              {clientSnapshot.viewport.lod
                ? ` ${clientSnapshot.viewport.lod.explanation}`
                : ''}
              {clientSnapshot.viewport.truncation.truncated
                ? '结果已按上限截断；请缩小范围继续检查。'
                : ''}
              {viewportQueueStats.droppedPendingRequestCount > 0
                ? ` 已丢弃 ${viewportQueueStats.droppedPendingRequestCount} 个过期视口请求。`
                : ''}
            </p>
          )}
          {pageState === 'empty-range' && (
            <div className="trace-workbench-empty" role="status">
              <p>当前范围没有匹配事件。</p>
              <button type="button" onClick={() => store.setViewport(session.range)}>
                返回全局范围
              </button>
            </div>
          )}
          {pageState === 'fatal-worker-error' && (
            <div className="trace-export-error" role="alert">
              <p>
                Worker 会话已失败。不会自动回退到主线程解析；
                请关闭工作台后重新建立会话，或使用报告页的“重新上传”选择文件。
              </p>
            </div>
          )}
          {(viewportError || clientSnapshot.queryErrors.viewport || clientSnapshot.lastError) && (
            <div className="trace-export-error" role="alert">
              <p>
                {viewportError
                  || clientSnapshot.queryErrors.viewport?.error.message
                  || clientSnapshot.lastError?.error.message}
              </p>
              {pageState === 'query-error' && (
                <button type="button" onClick={() => setViewportRetry(value => value + 1)}>
                  重试当前范围
                </button>
              )}
            </div>
          )}

          <section
            ref={analysisDrawerRef}
            id="trace-analysis-drawer"
            className={`trace-analysis-drawer ${drawerOpen ? 'is-open' : ''}`}
            aria-labelledby="trace-analysis-drawer-heading"
            aria-hidden={!expertAnalysisEnabled && !drawerOpen && !interaction.selection}
            hidden={!expertAnalysisEnabled && !drawerOpen && !interaction.selection}
            role={drawerOpen && narrowDetail ? 'dialog' : undefined}
            aria-modal={drawerOpen && narrowDetail ? true : undefined}
            tabIndex={drawerOpen ? -1 : undefined}
            onKeyDown={event => {
              if (!drawerOpen) return;
              if (event.key === 'Tab' && narrowDetail) {
                const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>(
                  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
                )].filter(element => !element.closest('[hidden]'));
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
                  event.preventDefault();
                  last?.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault();
                  first?.focus();
                }
                return;
              }
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              if (store.hasHistory()) restorePrevious();
              else closeDetail();
            }}
          >
            <div>
              <h3 id="trace-analysis-drawer-heading">分析详情</h3>
              <span className="trace-analysis-drawer-actions">
                {store.hasHistory() && (
                  <button type="button" onClick={restorePrevious}>返回先前视口</button>
                )}
                {drawerOpen && (
                  <button type="button" onClick={closeDetail}>关闭分析详情</button>
                )}
              </span>
            </div>
            {!detailsInvalidated
              && drawerOpen
              && clientSnapshot.eventDetail
              && detailOwnerEventId === interaction.selectedEventId ? (
              <>
                <p>
                  事件详情 · {clientSnapshot.eventDetail.detail.name}
                  {' · '}{clientSnapshot.eventDetail.detail.category}
                </p>
                <dl>
                  <div><dt>事件 ID</dt><dd>{clientSnapshot.eventDetail.detail.id}</dd></div>
                  <div><dt>开始</dt><dd>{clientSnapshot.eventDetail.detail.startUs} μs</dd></div>
                  <div><dt>持续</dt><dd>{clientSnapshot.eventDetail.detail.durationUs} μs</dd></div>
                  <div><dt>轨道</dt><dd>{clientSnapshot.eventDetail.detail.trackId}</dd></div>
                  <div>
                    <dt>状态</dt>
                    <dd>{clientSnapshot.eventDetail.detail.status ?? '未标记异常'}</dd>
                  </div>
                  <div>
                    <dt>发起事件</dt>
                    <dd>
                      {clientSnapshot.eventDetail.detail.initiatorId ? (
                        <button
                          type="button"
                          onClick={() => openDetail(clientSnapshot.eventDetail!.detail.initiatorId!)}
                        >
                          跳转发起事件
                        </button>
                      ) : '当前 Trace 未提供'}
                    </dd>
                  </div>
                  <div>
                    <dt>父事件</dt>
                    <dd>
                      {clientSnapshot.eventDetail.detail.parentId ? (
                        <button
                          type="button"
                          onClick={() => openDetail(clientSnapshot.eventDetail!.detail.parentId!)}
                        >
                          跳转父事件
                        </button>
                      ) : '当前 Trace 未提供'}
                    </dd>
                  </div>
                  <div>
                    <dt>子事件</dt>
                    <dd>
                      {clientSnapshot.eventDetail.detail.childIds.length > 0
                        ? clientSnapshot.eventDetail.detail.childIds.slice(0, 5).map(childId => (
                            <button type="button" key={childId} onClick={() => openDetail(childId)}>
                              跳转子事件
                            </button>
                          ))
                        : '当前 Trace 未提供'}
                    </dd>
                  </div>
                </dl>
                <button type="button" onClick={queryEvidence}>查看原始证据白名单详情</button>
              </>
            ) : stableEvent ? (
              <p>已选择 {stableEvent.name}。按 Enter 打开详情。</p>
            ) : (
              <p>选择事件后查看受控详情和原始证据引用。</p>
            )}
            {clientSnapshot.selection && interaction.selection && (
              <section aria-label="当前选区统计">
                <p>
                  选区匹配 {clientSnapshot.selection.matchedCount} 个事件
                  {' · '}
                  {Object.entries(clientSnapshot.selection.trackCounts)
                    .map(([trackId, count]) => `${trackId} ${count}`)
                    .join('，')}
                </p>
                <p>
                  {clientSnapshot.selection.truncation.truncated
                    ? `统计已截断：${clientSnapshot.selection.truncation.reason ?? '请缩小选区'}`
                    : '统计完整，未截断。'}
                </p>
              </section>
            )}
            {!detailsInvalidated
              && drawerOpen
              && clientSnapshot.evidence
              && evidenceOwnerEventId === interaction.selectedEventId ? (
              <section aria-label="Trace 原证据定位">
                <p role="status">
                  证据 · {clientSnapshot.evidence.evidence.name
                    ?? clientSnapshot.evidence.evidence.evidenceId}
                </p>
                <dl>
                  <div><dt>Evidence ID</dt><dd>{clientSnapshot.evidence.evidence.evidenceId}</dd></div>
                  <div><dt>类别 / 阶段</dt><dd>{clientSnapshot.evidence.evidence.category ?? '未记录'} / {clientSnapshot.evidence.evidence.phase ?? '未记录'}</dd></div>
                  <div><dt>原时间戳</dt><dd>{clientSnapshot.evidence.evidence.timestampUs === undefined ? '未记录' : `${clientSnapshot.evidence.evidence.timestampUs} μs`}</dd></div>
                  <div><dt>原持续时间</dt><dd>{clientSnapshot.evidence.evidence.durationUs === undefined ? '未记录' : `${clientSnapshot.evidence.evidence.durationUs} μs`}</dd></div>
                  <div><dt>进程 / 线程</dt><dd>{clientSnapshot.evidence.evidence.processId ?? '未记录'} / {clientSnapshot.evidence.evidence.threadId ?? '未记录'}</dd></div>
                </dl>
                <p className="trace-result-note">同一 Worker 会话返回的白名单定位字段；不包含 args、源码或完整原事件。</p>
              </section>
            ) : null}
            {detailError && <p className="trace-export-error" role="alert">{detailError}</p>}
            {selectionError && <p className="trace-export-error" role="alert">{selectionError}</p>}
            {evidenceError && <p className="trace-export-error" role="alert">{evidenceError}</p>}
            {expertAnalysisEnabled && (
              <ExpertAnalysisDrawer
                client={client}
                store={store}
                onOpenEvent={openDetail}
                onEscape={() => {
                  if (store.hasHistory()) restorePrevious();
                  else store.highlightEntity(undefined);
                }}
              />
            )}
            {crossSourceEnabled && (
              <CrossSourceEvidenceGraph
                client={client}
                store={store}
                onNavigate={entityId => {
                  store.saveHistory({
                    drawerOpen,
                    scrollTop: mainRef.current?.scrollTop ?? 0,
                  });
                  returnFocus.current.push({ evidenceEntityId: entityId });
                  store.highlightEntity(entityId);
                }}
                onEscape={() => {
                  if (store.hasHistory()) restorePrevious();
                  else store.highlightEntity(undefined);
                }}
              />
            )}
            {stage5Enabled && (
              <TraceComparisonPanel client={client} store={store} />
            )}
          </section>

          <section className="trace-timeline-narrow-list" aria-labelledby="trace-narrow-list-heading">
            <h3 id="trace-narrow-list-heading">窄屏事件列表</h3>
            <p>当前宽度不足以可靠展示完整 Canvas，以下为当前范围的受控事件列表。</p>
            {displayedEvents.length === 0 && rangeEvents.length > 0 && (
              <p role="status">当前范围存在事件，但相关轨道已隐藏或折叠。</p>
            )}
            <ol>
              {displayedEvents.slice(0, 100).map(event => (
                <li key={event.id}>
                  <button type="button" onClick={() => openTimelineDetail(event.id)}>
                    {event.name} · {(event.startUs / 1_000).toFixed(2)} ms
                  </button>
                </li>
              ))}
            </ol>
            {displayedEvents.length > 100 && (
              <p>
                当前列表显示 100 / {displayedEvents.length} 个事件；
                请缩小时间范围继续检查。
              </p>
            )}
          </section>
        </main>
      </div>
    </section>
  );
};

export default TraceTimelineWorkbench;
