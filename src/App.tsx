import { useState, useEffect, useLayoutEffect, useRef, Suspense, useCallback, useMemo } from 'react';
import { Layout, Button, message, FloatButton, Dropdown, Alert, Modal } from 'antd';
import {
  ReloadOutlined,
  DownloadOutlined,
  MedicineBoxOutlined,
  UnorderedListOutlined,
  RadarChartOutlined,
  SunOutlined,
  MoonOutlined,
  VerticalAlignTopOutlined,
  GlobalOutlined,
  FileTextOutlined,
  CodeOutlined,
  DownOutlined,
  FileSearchOutlined,
  ArrowLeftOutlined,
  MoreOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ApartmentOutlined,
  ApiOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  LinkOutlined,
  LockOutlined,
  SwapOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';

import type { ParsedEvent, AnalysisResult } from './parsers/netlog';
import { WORKER_RAW_DATA_MAX_ITEMS } from './constants/analysisThresholds';
import { HarAnalysisResult } from './harParser';
import FileReliabilitySummary from './components/shared/FileReliabilitySummary';
import FileQualityPanel from './components/shared/FileQualityPanel';
import FileFormatIcon from './components/shared/FileFormatIcon';
import ResultNavigation, { type ResultNavigationState, type ResultFileOption } from './components/shared/ResultNavigation';
import { LogAnalysisResult } from './logParser';
import {
  assertWorkerResultCurrent,
  commitRawReplacementInWorker,
  acceptRawReplacementInWorker,
  getNetlogAltSvcStateInWorker,
  getNetlogCacheStateInWorker,
  getNetlogDnsStateInWorker,
  getNetlogHttp2StateInWorker,
  getNetlogModulesStateInWorker,
  getNetlogPrerenderStateInWorker,
  getNetlogProxyStateInWorker,
  getNetlogQuicStateInWorker,
  getNetlogReportingStateInWorker,
  getNetlogSocketsStateInWorker,
  getNetlogStreamPoolStateInWorker,
  getNetlogTimelineStateInWorker,
  importNetlogDatasetInWorker,
  isWorkerSupported,
  largeNetlogTimeout,
  releaseNetlogDatasetInWorker,
  releaseRawDataInWorker,
  getWorkerReleaseAck,
  releaseWorkerReportBudget,
} from './workers/workerClient';
import { unavailableNetlogDatasetState, type NetlogDatasetState } from './workers/netlogDatasetTypes';
import {
  parseUploadedInput,
  type UploadFileTypeHint,
  type UploadedParseResult,
} from './upload/parseUploadedInput';
import { useTheme } from './theme';
import { NavigationProvider, useNavigation } from './contexts/NavigationContext';
import { useFileViewState } from './contexts/useFileViewState';
import type { DatasetNetworkModule } from './components/netlog/ExpertAnalysisTab';
import { EXPERT_SEGMENT_ITEMS } from './components/netlog/ExpertSegmentNav';
import { bindLocalFileIdentity, getFileIdentity } from './contexts/fileIdentity';
import UploadZone from './components/netlog/UploadZone';
import UploadEntry from './components/upload/UploadEntry';
import UploadGuideLinks from './components/upload/UploadGuideLinks';
import IpLookupPanel from './components/shared/IpLookupPanel';
import { cancelActiveTraceWorkerTask } from './workers/traceWorkerRegistry';
import { isTraceAnalysisEnabled } from './upload/traceUploadFeature';
import type { ParserMode } from './components/upload/ParserModeSelect';
import type { FileParserId } from './upload/fileFormatTypes';
import { isFileStreamParseSession } from './upload/fileFormatTypes';
import type { TraceAnalysisResult } from './diagnosis/trace';
import type { TraceWorkbenchClient } from './workbench/client';
import {
  createExecutableFileFormatRegistry,
  createFileParseInput,
} from './upload/createFileFormatIntake';
import { useAnalysisIntake } from './upload/useAnalysisIntake';
import { beginAnalysisWorkerTask, cancelActiveAnalysisWorkerTasks, MAX_ANALYSIS_HEAVY_WAITING, waitForAnalysisIntakeSettlement } from './workers/analysisWorkerRegistry';
import {
  confirmFileParser,
  prepareFileFormat,
} from './upload/fileFormatGateway';
import { retryableLazy } from './components/shared/retryableLazy';
import { ErrorBoundary } from './components/shared/ErrorBoundary';
import { LoadingOverlay } from './components/shared/LoadingOverlay';
import { AnalysisDisclaimer } from './components/shared/AnalysisDisclaimer';
import ResultWorkbenchShell, { type ResultWorkbenchNavItem } from './components/shared/ResultWorkbenchShell';
import { buildAppHash, parseAppHash, resolveTraceTab, TRACE_TABS, type FileType } from './utils/hashRouting';
import { buildNetlogJsonExport, buildNetlogCsvExport } from './utils/netlogExport';
import { useExportPreview } from './components/shared/useExportPreview';
import { usePageLeaveWarning } from './hooks/usePageLeaveWarning';
import type { IpRoutingConclusion } from './diagnosis/ipEvidence';
import './appShell.css';
import type { ReactElement, ReactNode } from 'react';
import { DiagnosisReadingProvider } from './components/shared/DiagnosisReadingContext';
import type { RelationshipSource } from './contexts/fileRelationships';
import FileRelationshipsWorkbench from './components/shared/FileRelationshipsWorkbench';
import './homeWorkspace.css';

const { Header, Content } = Layout;
const NO_NETLOG_REPORT = {};

const networkSidebarGroups: Partial<Record<DatasetNetworkModule, DatasetNetworkModule>> = {
  dns: 'dns',
  proxy: 'proxy',
  sockets: 'sockets',
  cache: 'sockets',
  http2: 'http2',
  quic: 'http2',
};

const netlogExpertShortcuts: Record<string, { subTab: string; module?: DatasetNetworkModule }> = {
  'sidebar-events': { subTab: 'events' },
  'sidebar-source-chain': { subTab: 'source-chain' },
  'sidebar-dns': { subTab: 'network-state', module: 'dns' },
  'sidebar-proxy': { subTab: 'network-state', module: 'proxy' },
  'sidebar-security': { subTab: 'security' },
  'sidebar-http2': { subTab: 'network-state', module: 'http2' },
  'sidebar-sockets': { subTab: 'network-state', module: 'sockets' },
  'sidebar-data-loaded': { subTab: 'data-loaded' },
  'sidebar-timeline': { subTab: 'timeline' },
  'sidebar-performance': { subTab: 'performance' },
  'sidebar-baseline': { subTab: 'baseline' },
  'sidebar-report': { subTab: 'report' },
  'sidebar-alt-svc': { subTab: 'network-state', module: 'alt-svc' },
  'sidebar-stream-pool': { subTab: 'network-state', module: 'stream-pool' },
  'sidebar-reporting': { subTab: 'network-state', module: 'reporting' },
  'sidebar-modules': { subTab: 'network-state', module: 'modules' },
  'sidebar-prerender': { subTab: 'network-state', module: 'prerender' },
};

// 页面级懒加载：减少首包体积（重型模块拆分）
const HarResultPage = retryableLazy(() => import('./components/har/HarResultPage'));
const LogResultPage = retryableLazy(() => import('./components/log/LogResultPage'));
const TraceResultPage = retryableLazy(() => import('./components/trace/TraceResultPage'));
const RawEvidenceExplorer = retryableLazy(() => import('./components/raw/RawEvidenceExplorer'));
const DatasetRawEvidenceExplorer = retryableLazy(() => import('./components/raw/DatasetRawEvidenceExplorer'));
const SummaryCards = retryableLazy(() => import('./components/netlog/SummaryCards'));
const NetLogRequestList = retryableLazy(() => import('./components/netlog/NetLogRequestList'));
const ConclusionActionTab = retryableLazy(() => import('./components/netlog/ConclusionActionTab'));
const EvidenceChainTab = retryableLazy(() => import('./components/netlog/EvidenceChainTab'));
const ExpertAnalysisTab = retryableLazy(() => import('./components/netlog/ExpertAnalysisTab'));

const LazyFallback: React.FC<{ text?: string }> = ({ text = '正在加载模块...' }) => (
  <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
    {text}
  </div>
);

type UploadFlowEvent =
  | 'upload-flow:upload-start'
  | 'upload-flow:summary-ready'
  | 'upload-flow:dataset-auto-start'
  | 'upload-flow:dataset-progress'
  | 'upload-flow:dataset-ready'
  | 'upload-flow:dataset-error'
  | 'upload-flow:dataset-takeover';

interface UploadFlowState {
  uploadStartedAt?: number;
  summaryReadyAt?: number;
  datasetStartedAt?: number;
  eventsPreview?: number;
}

interface SourceUpdate {
  taskId: string;
  kind: 'har' | 'netlog';
  file: File;
  controller: AbortController;
  phase: 'preparing' | 'confirming' | 'unconfirmed';
  parsed?: UploadedParseResult;
  published?: boolean;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function safeErrorMessage(error: unknown): string {
  const messageText = error instanceof Error
    ? error.message
    : error !== null
      && typeof error === 'object'
      && 'message' in error
      && typeof error.message === 'string'
      ? error.message
      : String(error);
  return messageText.replace(/https?:\/\/\S+/g, '<URL>').slice(0, 240);
}

/** 各 fileType 合法的 tab key 集合 */
const VALID_TABS: Record<string, string[]> = {
  netlog: ['conclusion', 'requests', 'evidence', 'expert', 'raw'],
  har: ['requests', 'summary', 'raw-evidence'],
  log: ['overview', 'flows', 'performance', 'raw'],
  trace: [...TRACE_TABS],
};

const fileTypeByParser: Record<FileParserId, FileType> = {
  'har@1': 'har',
  'chromium-netlog@1': 'netlog',
  'chromium-performance-trace@1': 'trace',
  'go-service-log@1': 'log',
};

/** 内部组件：可以使用 useNavigation 监听 tab 切换 */
interface FileReleaseControl {
  blockedReason: () => string | undefined;
  release: () => Promise<boolean>;
  cancel: () => void;
}

interface FileSessionProps {
  sessionId: string;
  active: boolean;
  home?: boolean;
  initialFile?: File;
  initialMode?: ParserMode;
  intakeRun?: number;
  resumeParserId?: FileParserId;
  taskPanel?: ReactNode;
  fileRail?: ReactNode;
  sessionNavigation?: (state: ResultNavigationState, render: (navigation: ReactNode) => ReactElement) => ReactElement;
  onNewFiles?: (files: File[], mode: ParserMode) => void;
  onIntakeSettled?: (id: string, run: number) => void;
  onQueueConfirm?: (id: string, parserId: FileParserId) => void;
  onReport?: (id: string, status: string, hasData: boolean, hash: string, parserMode: ParserMode, fileName?: string, error?: string, format?: FileParserId) => void;
  onSources?: (id: string, sources: RelationshipSource[]) => void;
  onReleaseControl?: (id: string, control: FileReleaseControl | undefined) => void;
  onReupload?: (id: string, paired: boolean) => void;
  onOpenReport?: (id: string) => void;
  releasing?: boolean;
}

const AppContent: React.FC<FileSessionProps> = ({
  sessionId, active, home = false, initialFile, initialMode, taskPanel, fileRail,
  sessionNavigation, onNewFiles, onReport, onSources, onReleaseControl, onReupload, onOpenReport, releasing = false,
  intakeRun = 0, resumeParserId, onIntakeSettled, onQueueConfirm,
}) => {
  const activeRef = useRef(active);
  activeRef.current = active;
  const sessionHash = useRef(window.location.hash);
  const sessionPositions = useRef({ home: { x: 0, y: 0 }, result: { x: 0, y: 0 } });
  useLayoutEffect(() => {
    if (!active) return;
    const key = home ? 'home' : 'result';
    const positions = sessionPositions.current;
    const position = positions[key];
    if (window.scrollX !== position.x || window.scrollY !== position.y) window.scrollTo(position.x, position.y);
    return () => { positions[key] = { x: window.scrollX, y: window.scrollY }; };
  }, [active, home]);
  const writeHash = useCallback((hash: string) => {
    sessionHash.current = hash;
    if (activeRef.current) window.location.hash = hash;
  }, []);
  const traceEnabled = isTraceAnalysisEnabled();
  const [hasData, setHasData] = useState(false);
  const [events, setEvents] = useState<ParsedEvent[]>([]);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [networkModule, setNetworkModule] = useFileViewState<DatasetNetworkModule>(
    result ?? NO_NETLOG_REPORT, 'netlog-network-state', 'module', 'dns',
  );
  const [netlogQualityOpen, setNetlogQualityOpen] = useState(false);
  useEffect(() => { setNetlogQualityOpen(false); }, [result]);
  const [harResult, setHarResult] = useState<HarAnalysisResult | null>(null);
  const [combinedLinked, setCombinedLinked] = useState(true);
  const [independentNetlogReport, setIndependentNetlogReport] = useState(false);
  const [sourceNames, setSourceNames] = useState<Partial<Record<'har' | 'netlog', string>>>({});
  const [harFileSize, setHarFileSize] = useState<number | undefined>();
  const [logResult, setLogResult] = useState<LogAnalysisResult | null>(null);
  const [traceResult, setTraceResult] = useState<TraceAnalysisResult | null>(null);
  const [traceWorkbenchClient, setTraceWorkbenchClient] = useState<TraceWorkbenchClient | null>(null);
  const [rawUploadDataByType, setRawUploadDataByType] = useState<{ har?: unknown; netlog?: unknown; log?: unknown }>({});
  const [rawDataIdByType, setRawDataIdByType] = useState<{ har?: string; netlog?: string }>({});
  const [netlogDataset, setNetlogDataset] = useState<NetlogDatasetState>(unavailableNetlogDatasetState);
  const [datasetBudgetReport, setDatasetBudgetReport] = useState<object | null>(null);
  const [currentNetlogFile, setCurrentNetlogFile] = useState<File | null>(null);
  const [fileType, setFileType] = useState<FileType>('netlog');
  const [loading, setLoading] = useState(false);
  const [loadingText, setLoadingText] = useState('正在分析日志数据...');
  const [exportingExpertEvidence, setExportingExpertEvidence] = useState(false);
  const [showBackTop, setShowBackTop] = useState(false);
  const [activeTab, setActiveTab] = useState('conclusion');
  const [activeSubTab, setActiveSubTab] = useState<string | undefined>();
  const [ipRoutingConclusions, setIpRoutingConclusions] = useState<IpRoutingConclusion[]>([]);
  const [parserMode, setParserMode] = useState<ParserMode>(initialMode ?? 'recommend');
  const [cancelRequested, setCancelRequested] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const intakeCancelledRef = useRef(false);
  const intakeExecutionRef = useRef(0);
  const activeIntakeTaskRef = useRef<string | undefined>(undefined);
  const netlogDatasetAnalysisId = netlogDataset.status === 'ready'
    ? netlogDataset.analysisId
    : undefined;
  const netlogExportOwner = useMemo(() => ({
    result,
    ipRoutingConclusions,
    datasetStatus: netlogDataset.status,
    datasetAnalysisId: netlogDatasetAnalysisId,
  }), [result, ipRoutingConclusions, netlogDataset.status, netlogDatasetAnalysisId]);
  const { openExportPreview, exportPreview } = useExportPreview(netlogExportOwner, result ?? undefined);
  const { mode, toggleTheme } = useTheme();
  const {
    intent,
    navigateTo,
    navigateBack,
    historyDepth,
    backLabel,
    resetNavigation,
    setFiles, setLocation, navigationError,
  } = useNavigation();
  const navigationFiles = useMemo(() => ({
    ...(harResult ? { har: getFileIdentity(harResult) } : {}),
    ...(result ? { netlog: getFileIdentity(result) } : {}),
    ...(logResult ? { log: getFileIdentity(logResult) } : {}),
    ...(traceResult ? { trace: getFileIdentity(traceResult) } : {}),
  }), [harResult, result, logResult, traceResult]);
  useLayoutEffect(() => { setFiles(navigationFiles); }, [navigationFiles, setFiles]);
  // Result objects identify revisions; switching a paired file restores its own
  // view without creating a new raw resident or an evidence-history entry.
  const reportPositions = useRef(new WeakMap<object, { tab: string; subTab?: string; independent: boolean }>());
  useLayoutEffect(() => {
    const owner = fileType === 'har' ? harResult : fileType === 'netlog' ? result : fileType === 'log' ? logResult : traceResult;
    if (owner) reportPositions.current.set(owner, { tab: activeTab, subTab: activeSubTab, independent: independentNetlogReport });
  }, [fileType, harResult, result, logResult, traceResult, activeTab, activeSubTab, independentNetlogReport]);
  const openReport = useCallback((type: FileType) => {
    const owner = type === 'har' ? harResult : type === 'netlog' ? result : type === 'log' ? logResult : traceResult;
    if (!owner) return;
    const saved = reportPositions.current.get(owner);
    const tab = saved?.tab ?? (type === 'har' ? 'summary' : type === 'log' ? 'overview' : 'conclusion');
    setFileType(type);
    setActiveTab(tab);
    setActiveSubTab(saved?.subTab);
    setIndependentNetlogReport(type === 'netlog' && harResult ? true : saved?.independent ?? false);
    writeHash(buildAppHash(type, tab, saved?.subTab));
  }, [harResult, result, logResult, traceResult, writeHash]);
  useLayoutEffect(() => {
    const sources: RelationshipSource[] = [];
    if (harResult) sources.push({
      sessionId, type: 'har', result: harResult, identity: getFileIdentity(harResult),
      name: sourceNames.har ?? 'HAR 文件', navigate: navigateTo, back: navigateBack,
      openReport: () => openReport('har'),
    });
    if (result) sources.push({
      sessionId, type: 'netlog', result, identity: getFileIdentity(result),
      name: sourceNames.netlog ?? 'NetLog 文件', navigate: navigateTo, back: navigateBack,
      openReport: () => openReport('netlog'),
    });
    onSources?.(sessionId, sources);
  }, [sessionId, result, harResult, sourceNames, navigateTo, navigateBack, onSources, openReport]);
  useEffect(() => () => onSources?.(sessionId, []), [sessionId, onSources]);
  useLayoutEffect(() => {
    setLocation({ tab: activeTab === 'expert' ? `expert/${activeSubTab || 'events'}` : activeTab,
      fileType, targetFile: navigationFiles[fileType], label: '返回原位置',
      source: independentNetlogReport ? 'relationship-independent-report' : undefined });
  }, [fileType, activeTab, activeSubTab, navigationFiles, setLocation, independentNetlogReport]);

  const invalidateTraceSession = useCallback(() => {
    cancelActiveTraceWorkerTask(sessionId);
    setTraceResult(null);
    setTraceWorkbenchClient(null);
    resetNavigation();
  }, [resetNavigation, sessionId]);

  // Ref 用于避免连续多文件上传时的 state 异步判断问题
  const resultRef = useRef<AnalysisResult | null>(null);
  const harResultRef = useRef<HarAnalysisResult | null>(null);
  const rawDataIdByTypeRef = useRef(rawDataIdByType);
  const datasetIndexTaskIdRef = useRef(0);
  const datasetAnalysisIdRef = useRef<string | undefined>(undefined);
  const uploadFlowRef = useRef<UploadFlowState>({});
  const intakeTaskIdRef = useRef(0);
  const intakeFileRef = useRef<File | undefined>(undefined);
  const intakeProbeAbortRef = useRef<AbortController | undefined>(undefined);
  const sourceUpdateRef = useRef<SourceUpdate | undefined>(undefined);
  // Disposal follows React's committed report lifetime, including hidden sessions.
  // Relation selection only borrows these objects and does not retire their budget.
  useEffect(() => () => {
    const update = sourceUpdateRef.current;
    if (result && !(update?.kind === 'netlog' && !update.published
      && update.phase !== 'preparing' && resultRef.current === result)) {
      releaseWorkerReportBudget(result);
    }
  }, [result]);
  useEffect(() => () => {
    const update = sourceUpdateRef.current;
    if (harResult && !(update?.kind === 'har' && !update.published
      && update.phase !== 'preparing' && harResultRef.current === harResult)) {
      releaseWorkerReportBudget(harResult);
    }
  }, [harResult]);
  useEffect(() => () => {
    if (datasetBudgetReport) releaseWorkerReportBudget(datasetBudgetReport);
  }, [datasetBudgetReport]);
  const sourceUpdateInputRef = useRef<HTMLInputElement>(null);
  const sourceUpdateKindRef = useRef<'har' | 'netlog'>('har');
  const [sourceUpdateStatus, setSourceUpdateStatus] = useState<SourceUpdate['phase'] | undefined>();
  const [sourceUpdateProgress, setSourceUpdateProgress] = useState('');

  // 从 URL hash 恢复 fileType + tab 状态
  useEffect(() => {
    if (initialFile) return;
    const { fileType: hashFileType, tab: hashTab, subTab: hashSubTab } = parseAppHash(window.location.hash);
    if (hashFileType && hashFileType in VALID_TABS) {
      setFileType(hashFileType);
    }
    if (hashTab) {
      const resolvedFileType = hashFileType && hashFileType in VALID_TABS ? hashFileType : 'netlog';
      const validTabs = VALID_TABS[resolvedFileType] || [];
      if (validTabs.includes(hashTab)) {
        setActiveTab(hashTab);
        setActiveSubTab(hashTab === 'expert' ? hashSubTab : undefined);
      }
    }
  }, [initialFile]);

  // 监听导航意图，自动切换 tab
  useEffect(() => {
    if (!intent || !active) return;
    if (intent.targetFile && !Object.values(navigationFiles).some(file =>
      file.fileKey === intent.targetFile?.fileKey && file.fileRevision === intent.targetFile.fileRevision)) return;
    if (intent.restoring) setIndependentNetlogReport(intent.source === 'relationship-independent-report' && intent.fileType === 'netlog');
    if (intent.source === 'relationship-independent-report' && intent.fileType === 'netlog') setIndependentNetlogReport(true);
    const nextFileType =
      intent.fileType && intent.fileType in VALID_TABS
        ? intent.fileType
        : fileType;
    if (nextFileType !== fileType) {
      setFileType(nextFileType);
    }
    const parsed = parseAppHash(buildAppHash(nextFileType, intent.tab));
    const nextTab = parsed.tab || intent.tab;
    const nextSubTab = parsed.subTab || (nextTab === 'expert' ? 'events' : undefined);
    setActiveTab(nextTab);
    setActiveSubTab(nextSubTab);
    writeHash(buildAppHash(nextFileType, nextTab, nextSubTab));
    // 注意：不在这里 consumeIntent，交给目标 tab 组件消费
  }, [intent, fileType, navigationFiles, active, writeHash]);

  const rememberRawData = (type: 'har' | 'netlog' | 'log', rawData?: unknown, rawDataId?: string) => {
    setRawUploadDataByType((prev) => ({ ...prev, [type]: rawData }));
    if (type === 'har' || type === 'netlog') {
      setRawDataIdByType((prev) => ({ ...prev, [type]: rawDataId }));
    }
  };

  useEffect(() => {
    const handleScroll = () => {
      setShowBackTop(window.scrollY > 300);
    };
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const loadTaskIdRef = useRef(0);
  const mountedRef = useRef(true);
  const useWorker = isWorkerSupported();

  useEffect(() => {
    rawDataIdByTypeRef.current = rawDataIdByType;
  }, [rawDataIdByType]);

  const releaseRawDataId = useCallback((rawDataId?: string) => {
    if (!rawDataId || !isWorkerSupported()) return;
    void releaseRawDataInWorker({ rawDataId }).catch(() => {
      message.warning('原始数据资源释放未完成，请勿将其视为已释放');
    });
  }, []);

  const releaseDatasetAnalysisId = useCallback((analysisId?: string) => {
    if (!analysisId || !isWorkerSupported()) return;
    void releaseNetlogDatasetInWorker({ analysisId }).then(result => {
      if (result.status === 'deferred') message.warning('Dataset 仍被查询使用，释放尚未完成');
    }).catch(() => {
      message.warning('Dataset 资源释放未完成，请勿将其视为已释放');
    });
  }, []);

  const logUploadFlow = useCallback((event: UploadFlowEvent, details: Record<string, unknown> = {}) => {
    console.info('[netlog-upload-flow]', {
      event,
      ...details,
    });
  }, []);

  const startDatasetIndexingForFile = useCallback(async (
    file: File,
    options?: { background?: boolean; token?: number }
  ) => {
    if (!isWorkerSupported()) {
      if (!options?.background) message.warning('当前浏览器不支持 Worker Dataset 索引');
      return;
    }
    const token = options?.token ?? ++datasetIndexTaskIdRef.current;
    const previousAnalysisId = datasetAnalysisIdRef.current;
    const previousDatasetState = netlogDataset;
    const datasetStartedAt = nowMs();
    uploadFlowRef.current.datasetStartedAt = datasetStartedAt;
    if (options?.background) {
      logUploadFlow('upload-flow:dataset-auto-start', {
        datasetAutoStartDelayMs: uploadFlowRef.current.summaryReadyAt
          ? Math.round(datasetStartedAt - uploadFlowRef.current.summaryReadyAt)
          : undefined,
        datasetStatus: 'importing',
      });
    }
    if (!options?.background) {
      setLoading(true);
      setLoadingText('正在构建 NetLog Dataset 索引...');
    }
    setNetlogDataset({ status: 'importing', phase: '正在构建 NetLog Dataset 索引...', startedAt: Date.now(), updatedAt: Date.now() });
    try {
      const meta = await importNetlogDatasetInWorker(file, {
        indexCurrentFileRevision: true,
        onProgress: (phase) => {
          if (!options?.background && token === datasetIndexTaskIdRef.current) setLoadingText(phase);
          if (token === datasetIndexTaskIdRef.current) {
            setNetlogDataset(prev => ({
              ...prev,
              status: 'importing',
              phase,
              updatedAt: Date.now(),
            }));
            logUploadFlow('upload-flow:dataset-progress', {
              phase,
              datasetStatus: 'importing',
              elapsedMs: Math.round(nowMs() - datasetStartedAt),
            });
          }
        },
        timeout: largeNetlogTimeout(file.size),
      });
      if (token !== datasetIndexTaskIdRef.current) {
        releaseDatasetAnalysisId(meta.analysisId);
        releaseWorkerReportBudget(meta);
        return;
      }
      if (previousAnalysisId && previousAnalysisId !== meta.analysisId) {
        releaseDatasetAnalysisId(previousAnalysisId);
      }
      datasetAnalysisIdRef.current = meta.analysisId;
      setDatasetBudgetReport(meta);
      const readyAt = nowMs();
      setNetlogDataset({
        status: 'ready',
        analysisId: meta.analysisId,
        eventCount: meta.eventCount,
        updatedAt: Date.now(),
      });
      logUploadFlow('upload-flow:dataset-ready', {
        analysisId: meta.analysisId,
        datasetStatus: 'ready',
        datasetEventCount: meta.eventCount,
        datasetImportMs: Math.round(readyAt - datasetStartedAt),
        datasetReadyMs: uploadFlowRef.current.uploadStartedAt
          ? Math.round(readyAt - uploadFlowRef.current.uploadStartedAt)
          : undefined,
      });
      logUploadFlow('upload-flow:dataset-takeover', {
        analysisId: meta.analysisId,
        datasetStatus: 'ready',
        datasetEventCount: meta.eventCount,
        activeExpertViews: ['events', 'data-loaded', 'timeline', 'dns', 'proxy', 'quic', 'http2', 'sockets', 'cache', 'alt-svc', 'stream-pool', 'reporting', 'modules', 'prerender', 'endpoint-evidence'],
      });
      if (!options?.background) {
        message.success(`Dataset 索引已就绪：${meta.eventCount ?? 0} 条事件`);
      } else {
        message.info(`Dataset 后台索引已就绪：${meta.eventCount ?? 0} 条事件`);
      }
    } catch (err) {
      if (token !== datasetIndexTaskIdRef.current) return;
      setNetlogDataset(previousAnalysisId && previousDatasetState.status === 'ready'
        ? previousDatasetState : {
        status: 'error',
        error: safeErrorMessage(err),
        updatedAt: Date.now(),
      });
      logUploadFlow('upload-flow:dataset-error', {
        datasetStatus: 'error',
        datasetImportMs: Math.round(nowMs() - datasetStartedAt),
        error: safeErrorMessage(err),
      });
      if (!options?.background) {
        message.error('Dataset 索引失败: ' + (err as Error).message);
      }
    } finally {
      if (!options?.background && token === datasetIndexTaskIdRef.current) {
        setLoading(false);
      }
    }
  }, [logUploadFlow, releaseDatasetAnalysisId, netlogDataset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadTaskIdRef.current += 1;
      intakeProbeAbortRef.current?.abort();
      const update = sourceUpdateRef.current;
      if (update?.phase === 'preparing') {
        update.controller.abort();
        cancelActiveAnalysisWorkerTasks(update.taskId);
      }
      cancelActiveTraceWorkerTask(sessionId);
      if (isWorkerSupported()) {
        for (const [kind, rawDataId] of Object.entries(rawDataIdByTypeRef.current)) {
          if (update && update.phase !== 'preparing' && kind === update.kind) continue;
          if (rawDataId) void releaseRawDataInWorker({ rawDataId }).catch(() => undefined);
        }
        const analysisId = datasetAnalysisIdRef.current;
        if (analysisId && !(update?.kind === 'netlog' && update.phase !== 'preparing')) {
          void releaseNetlogDatasetInWorker({ analysisId }).catch(() => undefined);
        }
      }
    };
  }, [sessionId]);

  const isActiveLoad = (taskId: number) => (
    mountedRef.current && taskId === loadTaskIdRef.current
  );

  const finishLoad = (taskId: number) => {
    if (isActiveLoad(taskId)) setLoading(false);
  };

  const intakeRegistry = useMemo(
    () => createExecutableFileFormatRegistry({ useWorker, traceEnabled, traceOwnerId: sessionId }),
    [traceEnabled, useWorker, sessionId],
  );

  // 追加上传：支持在已有数据基础上追加另一类型文件
  const handleSecondaryFileLoaded = async (
    data: unknown,
    isTextLog = false,
    repairInfo?: HarAnalysisResult['repairInfo'],
    fileTypeHint?: UploadFileTypeHint
  ) => {
    invalidateTraceSession();
    const taskId = ++loadTaskIdRef.current;
    setLoading(true);
    setLoadingText('正在解析追加文件...');
    if (data instanceof File && fileTypeHint === 'netlog') {
      uploadFlowRef.current = {
        uploadStartedAt: nowMs(),
      };
      logUploadFlow('upload-flow:upload-start', { datasetStatus: 'fallback' });
    }

    try {
      if ((isTextLog || fileTypeHint === 'log') && typeof data === 'string') {
        message.warning('追加 .log 文件不支持联合诊断，请上传 HAR 或 NetLog');
        finishLoad(taskId);
        return;
      }

      let parsed: UploadedParseResult;
      if (data instanceof File && !fileTypeHint && !isTextLog) {
        const gatewayTaskId = `${sessionId}-secondary-${taskId}`;
        const input = await createFileParseInput(data, gatewayTaskId, {
          onProgress: progress => {
            if (isActiveLoad(taskId)) setLoadingText(progress.label);
          },
        });
        const prepared = await prepareFileFormat(input, intakeRegistry);
        if (prepared.kind !== 'auto-ready' && prepared.kind !== 'expert-ready') {
          if (isFileStreamParseSession(input.payload) && !input.payload.stream.locked) {
            await input.payload.stream.cancel().catch(() => undefined);
          }
          throw new Error(
            prepared.resolution.kind === 'unsupported'
              ? '无法确认追加文件的格式'
              : '追加文件同时匹配多种格式，未执行解析',
          );
        }
        parsed = await confirmFileParser<UploadedParseResult>(
          input,
          prepared.parserId,
          intakeRegistry,
          {
            taskId: gatewayTaskId,
            isCancelled: () => !isActiveLoad(taskId),
            onProgress: progress => {
              if (isActiveLoad(taskId)) setLoadingText(progress.label);
            },
          },
        );
      } else {
        parsed = await parseUploadedInput({
          data,
          isTextLog,
          repairInfo,
          fileTypeHint,
          useWorker,
          traceOwnerId: sessionId,
          isCancelled: () => !isActiveLoad(taskId),
          onProgress: (phase) => {
            if (isActiveLoad(taskId)) setLoadingText(phase);
          },
        });
      }

      if (!isActiveLoad(taskId)) {
        if (parsed.kind === 'trace') await parsed.workbench?.close();
        if ('rawDataId' in parsed && useWorker && parsed.rawDataId) {
          releaseRawDataId(parsed.rawDataId);
        }
        return;
      }

      if (parsed.kind === 'log') {
        message.warning('追加 .log 文件不支持联合诊断，请上传 HAR 或 NetLog');
        finishLoad(taskId);
        return;
      }

      if (parsed.kind === 'trace') {
        await parsed.workbench?.close();
        message.warning('Trace 当前不参与 HAR/NetLog 联合诊断');
        finishLoad(taskId);
        return;
      }

      if (parsed.kind === 'har') {
        setCombinedLinked(true);
        setIndependentNetlogReport(false);
        setSourceNames(previous => ({ ...previous, har: data instanceof File ? data.name : 'HAR 文件' }));
        bindLocalFileIdentity(parsed.result, data instanceof File ? data : undefined);
        setHarResult(parsed.result);
        setHarFileSize(data instanceof File ? data.size : undefined);
        harResultRef.current = parsed.result;
        const previousHarRawDataId = rawDataIdByTypeRef.current.har;
        if (useWorker && parsed.rawDataId && previousHarRawDataId && previousHarRawDataId !== parsed.rawDataId) {
          releaseRawDataId(previousHarRawDataId);
        }
        rememberRawData('har', parsed.rawData, parsed.rawDataId);

        if (resultRef.current) {
          setFileType('netlog');
          setActiveTab('conclusion');
          setActiveSubTab(undefined);
          writeHash(buildAppHash('netlog', 'conclusion'));
          message.success(`追加 HAR 成功（${parsed.result.totalRequests} 请求），联合诊断已启用`);
        } else {
          setFileType('har');
          setActiveTab('summary');
          setActiveSubTab(undefined);
          writeHash(buildAppHash('har', 'summary'));
          message.success(`追加 HAR 成功（${parsed.result.totalRequests} 请求）`);
        }

        setHasData(true);
        finishLoad(taskId);
        return;
      }

      setEvents(parsed.events);
      setCombinedLinked(true);
      setIndependentNetlogReport(false);
      setSourceNames(previous => ({ ...previous, netlog: data instanceof File ? data.name : 'NetLog 文件' }));
      bindLocalFileIdentity(parsed.result, data instanceof File ? data : undefined);
      setResult(parsed.result);
      setDatasetBudgetReport(null);
      if (data instanceof File && parsed.dataset?.status === 'fallback') {
        const summaryReadyAt = nowMs();
        uploadFlowRef.current.summaryReadyAt = summaryReadyAt;
        uploadFlowRef.current.eventsPreview = parsed.events.length;
        logUploadFlow('upload-flow:summary-ready', {
          datasetStatus: 'fallback',
          summaryScanMs: uploadFlowRef.current.uploadStartedAt
            ? Math.round(summaryReadyAt - uploadFlowRef.current.uploadStartedAt)
            : undefined,
          eventsPreview: parsed.events.length,
          datasetEventCount: parsed.result.largeFileMode?.parsedEvents,
        });
      }
      const previousDatasetAnalysisId = datasetAnalysisIdRef.current;
      if (previousDatasetAnalysisId) {
        releaseDatasetAnalysisId(previousDatasetAnalysisId);
        datasetAnalysisIdRef.current = undefined;
      }
      const datasetToken = ++datasetIndexTaskIdRef.current;
      setNetlogDataset(parsed.dataset || unavailableNetlogDatasetState);
      if (parsed.dataset?.status === 'ready' && parsed.dataset.analysisId) {
        datasetAnalysisIdRef.current = parsed.dataset.analysisId;
        logUploadFlow('upload-flow:dataset-ready', {
          analysisId: parsed.dataset.analysisId,
          datasetStatus: 'ready',
          datasetEventCount: parsed.dataset.eventCount,
          datasetImportMs: 0,
          datasetReadyMs: uploadFlowRef.current.uploadStartedAt
            ? Math.round(nowMs() - uploadFlowRef.current.uploadStartedAt)
            : undefined,
          singleScanDataset: true,
        });
        logUploadFlow('upload-flow:dataset-takeover', {
          analysisId: parsed.dataset.analysisId,
          datasetStatus: 'ready',
          datasetEventCount: parsed.dataset.eventCount,
          activeExpertViews: ['events', 'data-loaded', 'timeline', 'dns', 'proxy', 'quic', 'http2', 'sockets', 'cache', 'alt-svc', 'stream-pool', 'reporting', 'modules', 'prerender', 'endpoint-evidence'],
          singleScanDataset: true,
        });
      }
      setCurrentNetlogFile(data instanceof File ? data : null);
      resultRef.current = parsed.result;
      const previousNetlogRawDataId = rawDataIdByTypeRef.current.netlog;
      if (useWorker && parsed.rawDataId && previousNetlogRawDataId && previousNetlogRawDataId !== parsed.rawDataId) {
        releaseRawDataId(previousNetlogRawDataId);
      }
      rememberRawData('netlog', parsed.rawData, parsed.rawDataId);
      if (data instanceof File && useWorker && parsed.dataset?.status === 'fallback') {
        void startDatasetIndexingForFile(data, { background: true, token: datasetToken });
      }

      if (harResultRef.current) {
        setFileType('netlog');
        setActiveTab('conclusion');
        setActiveSubTab(undefined);
        writeHash(buildAppHash('netlog', 'conclusion'));
        message.success(`追加 NetLog 成功（${parsed.events.length} 事件），联合诊断已启用`);
      } else {
        setFileType('netlog');
        setActiveTab('conclusion');
        setActiveSubTab(undefined);
        writeHash(buildAppHash('netlog', 'conclusion'));
        message.success(`追加 NetLog 成功（${parsed.events.length} 事件）`);
      }

      setHasData(true);
      finishLoad(taskId);
    } catch (err) {
      if (!isActiveLoad(taskId)) return;
      finishLoad(taskId);
      if (
        err !== null
        && typeof err === 'object'
        && 'detail' in err
        && err.detail !== null
        && typeof err.detail === 'object'
        && 'code' in err.detail
        && err.detail.code === 'TRACE_CANCELLED'
      ) return;
      message.error('追加文件解析失败: ' + (err as Error).message);
    }
  };

  const commitIntakeResult = useCallback(async (
    value: unknown,
    parserId: FileParserId,
    replacementFile?: File,
  ) => {
    const parsed = value as UploadedParseResult;
    if (parsed.kind !== fileTypeByParser[parserId]) {
      if (parsed.kind === 'trace') await parsed.workbench?.close();
      throw new Error('解析器返回的数据类型与绑定结果不一致');
    }

    setIpRoutingConclusions([]);
    if (parsed.kind === 'trace') {
      setTraceResult(parsed.result);
      setTraceWorkbenchClient(parsed.workbench ?? null);
      setFileType('trace');
      setActiveTab('conclusion');
      setActiveSubTab(undefined);
      setHasData(true);
      writeHash(buildAppHash('trace', 'conclusion'));
      return;
    }

    if (parsed.kind === 'log') {
      setLogResult(parsed.result);
      setFileType('log');
      setActiveTab('overview');
      setActiveSubTab(undefined);
      setHasData(true);
      writeHash(buildAppHash('log', 'overview'));
      message.success(`成功解析 ${parsed.result.stats.total} 条日志记录`);
      return;
    }

    if (parsed.kind === 'har') {
      setSourceNames(previous => ({ ...previous, har: (replacementFile ?? intakeFileRef.current)?.name ?? 'HAR 文件' }));
      bindLocalFileIdentity(parsed.result, replacementFile ?? intakeFileRef.current);
      setHarResult(parsed.result);
      setHarFileSize((replacementFile ?? intakeFileRef.current)?.size);
      harResultRef.current = parsed.result;
      const previousRawDataId = rawDataIdByTypeRef.current.har;
      if (
        useWorker
        && !replacementFile
        && parsed.rawDataId
        && previousRawDataId
        && previousRawDataId !== parsed.rawDataId
      ) {
        releaseRawDataId(previousRawDataId);
      }
      rememberRawData('har', parsed.rawData, parsed.rawDataId);
      const joint = resultRef.current !== null;
      setFileType(joint ? 'netlog' : 'har');
      setActiveTab(joint ? 'conclusion' : 'summary');
      setActiveSubTab(undefined);
      setHasData(true);
      writeHash(buildAppHash(
        joint ? 'netlog' : 'har',
        joint ? 'conclusion' : 'summary',
      ));
      message.success(
        joint
          ? `成功解析 ${parsed.result.totalRequests} 个 HAR 请求，已启用联合诊断`
          : `成功解析 ${parsed.result.totalRequests} 个 HAR 请求`,
      );
      return;
    }

    const sourceFile = replacementFile ?? intakeFileRef.current;
    setSourceNames(previous => ({ ...previous, netlog: sourceFile?.name ?? 'NetLog 文件' }));
    bindLocalFileIdentity(parsed.result, sourceFile);
    uploadFlowRef.current = { uploadStartedAt: nowMs() };
    logUploadFlow('upload-flow:upload-start', {
      datasetStatus: parsed.dataset?.status ?? 'unavailable',
    });
    if (parsed.dataset?.status === 'fallback') {
      uploadFlowRef.current.summaryReadyAt = nowMs();
      uploadFlowRef.current.eventsPreview = parsed.events.length;
      logUploadFlow('upload-flow:summary-ready', {
        datasetStatus: 'fallback',
        eventsPreview: parsed.events.length,
        datasetEventCount: parsed.result.largeFileMode?.parsedEvents,
      });
    }
    setEvents(parsed.events);
    setResult(parsed.result);
    setDatasetBudgetReport(null);
    resultRef.current = parsed.result;
    setCurrentNetlogFile(sourceFile ?? null);
    const previousDatasetAnalysisId = datasetAnalysisIdRef.current;
    if (previousDatasetAnalysisId) {
      releaseDatasetAnalysisId(previousDatasetAnalysisId);
      datasetAnalysisIdRef.current = undefined;
    }
    const datasetToken = ++datasetIndexTaskIdRef.current;
    setNetlogDataset(parsed.dataset ?? unavailableNetlogDatasetState);
    if (parsed.dataset?.status === 'ready' && parsed.dataset.analysisId) {
      datasetAnalysisIdRef.current = parsed.dataset.analysisId;
      logUploadFlow('upload-flow:dataset-ready', {
        analysisId: parsed.dataset.analysisId,
        datasetStatus: 'ready',
        datasetEventCount: parsed.dataset.eventCount,
        singleScanDataset: true,
      });
      logUploadFlow('upload-flow:dataset-takeover', {
        analysisId: parsed.dataset.analysisId,
        datasetStatus: 'ready',
        datasetEventCount: parsed.dataset.eventCount,
        singleScanDataset: true,
      });
    }
    const previousRawDataId = rawDataIdByTypeRef.current.netlog;
    if (
      useWorker
      && !replacementFile
      && parsed.rawDataId
      && previousRawDataId
      && previousRawDataId !== parsed.rawDataId
    ) {
      releaseRawDataId(previousRawDataId);
    }
    rememberRawData('netlog', parsed.rawData, parsed.rawDataId);
    if (
      sourceFile
      && useWorker
      && parsed.dataset?.status === 'fallback'
    ) {
      void startDatasetIndexingForFile(sourceFile, {
        background: true,
        token: datasetToken,
      });
    }
    setFileType('netlog');
    setActiveTab('conclusion');
    setActiveSubTab(undefined);
    setHasData(true);
    writeHash(buildAppHash('netlog', 'conclusion'));
    message.success(
      harResultRef.current
        ? `成功解析 ${parsed.events.length} 个事件，已启用联合诊断`
        : `成功解析 ${parsed.events.length} 个事件`,
    );
  }, [
    logUploadFlow,
    releaseDatasetAnalysisId,
    releaseRawDataId,
    startDatasetIndexingForFile,
    useWorker,
    writeHash,
  ]);

  const discardedIntakeCleanup = useRef<Promise<void>>(Promise.resolve());
  const discardIntakeResult = useCallback((value: unknown) => {
    const parsed = value as UploadedParseResult;
    discardedIntakeCleanup.current = (async () => {
      if (parsed.kind === 'trace') {
        await parsed.workbench?.close();
        return;
      }
      if (parsed.kind === 'har' || parsed.kind === 'netlog') {
        releaseWorkerReportBudget(parsed.result);
        if (parsed.kind === 'netlog' && parsed.dataset?.status === 'ready') {
          const releaseId = `${sessionId}-discard-dataset-${parsed.dataset.analysisId}`;
          await releaseNetlogDatasetInWorker({ analysisId: parsed.dataset.analysisId }, { releaseId });
          if (getWorkerReleaseAck(releaseId)?.status !== 'released') throw new Error('候选 Dataset 释放尚未确认');
        }
        if (parsed.rawDataId) {
          const releaseId = `${sessionId}-discard-raw-${parsed.rawDataId}`;
          await releaseRawDataInWorker({ rawDataId: parsed.rawDataId }, { releaseId });
          if (getWorkerReleaseAck(releaseId)?.status !== 'released') throw new Error('候选原始证据释放尚未确认');
        }
      }
    })();
    void discardedIntakeCleanup.current.catch(error => {
      message.warning(safeErrorMessage(error));
    });
  }, [sessionId]);
  const intake = useAnalysisIntake({
    registry: intakeRegistry,
    onResult: commitIntakeResult,
    onDiscard: discardIntakeResult,
  });

  const releaseBlockedReason = useCallback(() => {
    // Parsing and replacement transactions must finish before accepted
    // resources can be released; cancellation requests alone are not proof.
    if (sourceUpdateRef.current || intakeProbeAbortRef.current || loading
      || netlogDataset.status === 'importing'
      || !['idle', 'completed', 'failed', 'awaiting-confirmation'].includes(intake.state.status)) {
      return '请先取消或等待当前解析、索引或来源更新完成，再释放文件。';
    }
    return undefined;
  }, [intake.state.status, loading, netlogDataset.status]);
  const releaseOwnedFile = useCallback(async () => {
    const blockedReason = releaseBlockedReason();
    if (blockedReason) throw new Error(blockedReason);
    let deferred = false;
    for (const rawDataId of Object.values(rawDataIdByTypeRef.current)) {
      if (!rawDataId) continue;
      const releaseId = `${sessionId}-file-release-raw-${rawDataId}`;
      await releaseRawDataInWorker({ rawDataId }, { releaseId });
      const ack = getWorkerReleaseAck(releaseId);
      if (!ack) throw new Error('尚未收到原始数据释放回执，请重试。');
      if (ack.status === 'rejected') throw new Error('Worker 拒绝了资源释放，尚未完成。请重试。');
      if (ack.status === 'deferred') deferred = true;
    }
    const analysisId = datasetAnalysisIdRef.current;
    if (analysisId) {
      const ack = await releaseNetlogDatasetInWorker({ analysisId }, { releaseId: `${sessionId}-file-release-dataset-${analysisId}` });
      if (ack.status === 'deferred') deferred = true;
    }
    if (deferred) return false;
    await traceWorkbenchClient?.close();
    cancelActiveTraceWorkerTask(sessionId);
    intake.cancel();
    intakeFileRef.current = undefined;
    rawDataIdByTypeRef.current = {};
    datasetAnalysisIdRef.current = undefined;
    return true;
  }, [sessionId, intake, releaseBlockedReason, traceWorkbenchClient]);
  const cancelIntake = useCallback(() => {
    intakeCancelledRef.current = true;
    setCancelRequested(true);
    intakeProbeAbortRef.current?.abort();
    invalidateTraceSession();
    intake.cancel();
    const taskId = activeIntakeTaskRef.current;
    if (taskId) void Promise.all([waitForAnalysisIntakeSettlement(taskId), discardedIntakeCleanup.current]).then(() => {
      if (activeIntakeTaskRef.current !== taskId || !intakeCancelledRef.current) return;
      setCancelRequested(false);
      setCancelled(true);
    }).catch(error => message.warning(safeErrorMessage(error)));
    message.info('已请求停止分析；任务停止和资源释放尚需确认');
  }, [intake, invalidateTraceSession]);
  useLayoutEffect(() => {
    onReleaseControl?.(sessionId, { release: releaseOwnedFile, blockedReason: releaseBlockedReason, cancel: cancelIntake });
    return () => onReleaseControl?.(sessionId, undefined);
  }, [sessionId, onReleaseControl, releaseOwnedFile, releaseBlockedReason, cancelIntake]);

  const preparingParser = intake.state.status === 'parsing' ? intake.state.parserId : undefined;
  useEffect(() => {
    if (preparingParser === 'har@1') void HarResultPage.preload();
    if (preparingParser === 'go-service-log@1') void LogResultPage.preload();
    if (preparingParser === 'chromium-performance-trace@1') void TraceResultPage.preload();
    if (preparingParser === 'chromium-netlog@1') {
      void SummaryCards.preload();
      void ConclusionActionTab.preload();
    }
  }, [preparingParser]);

  const runIntakeFile = useCallback(async (file: File, run: number, confirmedParser?: FileParserId) => {
    if (releasing) return;
    const execution = ++intakeExecutionRef.current;
    if (confirmedParser) {
      const taskId = activeIntakeTaskRef.current;
      try { await intake.confirm(confirmedParser); }
      finally {
        if (taskId) await waitForAnalysisIntakeSettlement(taskId);
        if (execution === intakeExecutionRef.current) onIntakeSettled?.(sessionId, run);
      }
      return;
    }
    setCancelRequested(false);
    setCancelled(false);
    intakeCancelledRef.current = false;
    invalidateTraceSession();
    const taskId = `${sessionId}-intake-${++intakeTaskIdRef.current}`;
    activeIntakeTaskRef.current = taskId;
    intakeProbeAbortRef.current?.abort();
    const probeAbortController = new AbortController();
    intakeProbeAbortRef.current = probeAbortController;
    intakeFileRef.current = file;
    intake.begin(taskId);
    try {
      const input = await createFileParseInput(file, taskId, {
        signal: probeAbortController.signal,
        onProgress: progress => intake.reportProgress(taskId, progress),
      });
      if (probeAbortController.signal.aborted) return;
      await intake.prepare(
        input,
        parserMode === 'recommend' ? undefined : parserMode,
      );
    } catch (error) {
      if (
        probeAbortController.signal.aborted
        || (error instanceof DOMException && error.name === 'AbortError')
      ) return;
      intake.fail(taskId, safeErrorMessage(error));
    } finally {
      await waitForAnalysisIntakeSettlement(taskId);
      if (intakeProbeAbortRef.current === probeAbortController) {
        intakeProbeAbortRef.current = undefined;
      }
      if (execution === intakeExecutionRef.current) onIntakeSettled?.(sessionId, run);
    }
  }, [intake, invalidateTraceSession, parserMode, sessionId, releasing, onIntakeSettled]);

  const handleIntakeFiles = useCallback((files: File[]) => {
    if (!releasing) onNewFiles?.(files, parserMode);
  }, [onNewFiles, parserMode, releasing]);

  const handleInitialFileRef = useRef(runIntakeFile);
  handleInitialFileRef.current = runIntakeFile;
  const resumeParserRef = useRef(resumeParserId);
  resumeParserRef.current = resumeParserId;
  useEffect(() => {
    if (!initialFile || !intakeRun) return;
    // StrictMode replays mount effects after their cleanup cancels intake.
    // Restart for that new lifetime without restarting on ordinary renders.
    // Selecting a format only queues it. Execute when admission increments
    // the run, not when the requested parser prop changes.
    void handleInitialFileRef.current(initialFile, intakeRun, resumeParserRef.current);
  }, [initialFile, intakeRun]);

  const taskStatus = sourceUpdateStatus ? `更新来源：${sourceUpdateStatus}`
    : loading ? '处理中' : cancelRequested ? 'cancel-requested' : cancelled ? 'cancelled'
    : intake.state.status === 'awaiting-confirmation' && intake.state.resolution.kind === 'unsupported' ? 'failed' : intake.state.status;
  const taskError = intake.state.status === 'failed' ? safeErrorMessage(intake.state.message)
    : intake.state.status === 'awaiting-confirmation' && intake.state.resolution.kind === 'unsupported'
      ? '无法确认文件类型：没有发现 HAR、NetLog、Performance Trace 或 Go Log 的完整结构。' : undefined;
  const taskFormat = 'parserId' in intake.state ? intake.state.parserId : undefined;
  useEffect(() => {
    onReport?.(sessionId, taskStatus, hasData, sessionHash.current, parserMode, intakeFileRef.current?.name, taskError, taskFormat);
  }, [sessionId, taskStatus, hasData, fileType, activeTab, activeSubTab, parserMode, onReport, taskError, taskFormat]);
  useEffect(() => {
    if (active && !home && hasData) window.location.hash = sessionHash.current;
  }, [active, home, hasData]);

  const clearSourceUpdate = (update: SourceUpdate) => {
    if (sourceUpdateRef.current !== update) return;
    if (update.parsed && !update.published && (update.parsed.kind === 'har' || update.parsed.kind === 'netlog')) {
      releaseWorkerReportBudget(update.parsed.result);
    }
    sourceUpdateRef.current = undefined;
    if (mountedRef.current) setSourceUpdateStatus(undefined);
  };

  const cancelSourceUpdate = () => {
    const update = sourceUpdateRef.current;
    if (!update || update.phase !== 'preparing') return;
    update.controller.abort();
    cancelActiveAnalysisWorkerTasks(update.taskId);
    clearSourceUpdate(update);
    message.info('已请求取消更新；提交前保留原来源，候选资源在实际停止后释放');
  };

  const confirmSourceUpdate = async (update: SourceUpdate, inspectOnly = false) => {
    const parsed = update.parsed;
    if (!parsed || (parsed.kind !== 'har' && parsed.kind !== 'netlog')) return;
    update.phase = 'confirming';
    setSourceUpdateStatus('confirming');
    try {
      const terminal = await commitRawReplacementInWorker(parsed.result, { inspectOnly });
      if (terminal === 'lost') {
        clearSourceUpdate(update);
        message.error('分析 Worker 已丢失；本次会话资源不可用，请重新上传。不能将实例故障视为更新回滚');
        return;
      }
      if (terminal === 'unconfirmed') {
        update.phase = 'unconfirmed';
        if (mountedRef.current) setSourceUpdateStatus('unconfirmed');
        return;
      }
      if (terminal === 'rejected') {
        clearSourceUpdate(update);
        message.warning('本次更新未提交，原来源已保留');
        return;
      }
      if (!mountedRef.current) return;
      // Publish once from the original transaction's immutable file/result.
      // A missing terminal acceptance ACK must never republish or release B.
      if (!update.published) {
        await commitIntakeResult(parsed, update.kind === 'har' ? 'har@1' : 'chromium-netlog@1', update.file);
        update.published = true;
      }
      await acceptRawReplacementInWorker(parsed.result);
      clearSourceUpdate(update);
    } catch {
      update.phase = 'unconfirmed';
      if (mountedRef.current) setSourceUpdateStatus('unconfirmed');
    }
  };

  const handleSourceUpdateFile = async (file?: File) => {
    if (!file || sourceUpdateRef.current || !resultRef.current || !harResultRef.current) return;
    const kind = sourceUpdateKindRef.current;
    const update: SourceUpdate = {
      taskId: `${sessionId}-source-update-${++intakeTaskIdRef.current}`,
      kind, file, controller: new AbortController(), phase: 'preparing',
    };
    sourceUpdateRef.current = update;
    setSourceUpdateStatus('preparing');
    setSourceUpdateProgress('正在识别更新文件');
    beginAnalysisWorkerTask(update.taskId);
    const rawDataId = rawDataIdByTypeRef.current[kind];
    const registry = createExecutableFileFormatRegistry({
      useWorker, traceEnabled,
      traceOwnerId: sessionId,
      replacement: useWorker && rawDataId ? { kind, rawDataId } : undefined,
    });
    try {
      const input = await createFileParseInput(file, update.taskId, { signal: update.controller.signal });
      const prepared = await prepareFileFormat(input, registry);
      const parserId = kind === 'har' ? 'har@1' : 'chromium-netlog@1';
      if ((prepared.kind !== 'auto-ready' && prepared.kind !== 'expert-ready')
        || prepared.parserId !== parserId || update.controller.signal.aborted) {
        if (isFileStreamParseSession(input.payload) && !input.payload.stream.locked) {
          await input.payload.stream.cancel().catch(() => undefined);
        }
        if (update.controller.signal.aborted) return;
        throw new Error('更新文件格式与所选来源不匹配；原数据未改变');
      }
      const parsed = await confirmFileParser<UploadedParseResult>(input, parserId, registry, {
        taskId: update.taskId,
        isCancelled: () => update.controller.signal.aborted,
        onProgress: progress => {
          if (sourceUpdateRef.current === update) setSourceUpdateProgress(progress.label);
        },
      });
      if (update.controller.signal.aborted || !mountedRef.current) {
        // Worker replacements stay private and are discarded by cancellation.
        if (!rawDataId && 'rawDataId' in parsed) releaseRawDataId(parsed.rawDataId);
        return;
      }
      update.parsed = parsed;
      await confirmSourceUpdate(update);
    } catch (error) {
      if (update.controller.signal.aborted) return;
      cancelActiveAnalysisWorkerTasks(update.taskId);
      clearSourceUpdate(update);
      message.error(`更新失败：${safeErrorMessage(error)}`);
    }
  };

  const handleReset = () => {
    const update = sourceUpdateRef.current;
    if (update && update.phase !== 'preparing') {
      message.warning('正在确认原更新事务；暂缓清空，避免删除待核对的来源。请使用“核对更新结果”');
      return;
    }
    // Independent reports are owned by the parent session, including its File
    // reference. A legacy paired owner requires confirmation of both sources.
    if (onReupload) {
      onReupload(sessionId, Boolean(harResult && result));
      return;
    }
    cancelSourceUpdate();
    loadTaskIdRef.current += 1;
    intakeProbeAbortRef.current?.abort();
    intakeProbeAbortRef.current = undefined;
    invalidateTraceSession();
    intake.cancel();
    setHasData(false);
    setEvents([]);
    setResult(null);
    setHarResult(null);
    setSourceNames({});
    setCombinedLinked(true);
    setIndependentNetlogReport(false);
    setHarFileSize(undefined);
    setLogResult(null);
    setTraceResult(null);
    setTraceWorkbenchClient(null);
    setRawUploadDataByType({});
    const rawDataIdsToRelease = Object.values(rawDataIdByTypeRef.current);
    const analysisIdToRelease = datasetAnalysisIdRef.current;
    setRawDataIdByType({});
    datasetIndexTaskIdRef.current += 1;
    datasetAnalysisIdRef.current = undefined;
    setNetlogDataset(unavailableNetlogDatasetState);
    setDatasetBudgetReport(null);
    setCurrentNetlogFile(null);
    if (useWorker) {
      rawDataIdsToRelease.forEach(releaseRawDataId);
      releaseDatasetAnalysisId(analysisIdToRelease);
    }
    setLoading(false);
    resultRef.current = null;
    harResultRef.current = null;
    setFileType('netlog');
    setActiveTab('conclusion');
    setActiveSubTab(undefined);
    setIpRoutingConclusions([]);
    setParserMode('recommend');
    writeHash('');
  };

  const handleNetlogTabChange = (key: string) => {
    const shortcut = netlogExpertShortcuts[key];
    const tab = shortcut ? 'expert' : key;
    setIndependentNetlogReport(false);
    if (shortcut?.module) setNetworkModule(shortcut.module);
    setActiveTab(tab);
    const nextSubTab = shortcut?.subTab;
    setActiveSubTab(nextSubTab);
    writeHash(buildAppHash('netlog', tab, nextSubTab));
  };

  const handleStartDatasetIndexing = async () => {
    if (!currentNetlogFile) {
      message.warning('当前没有可用于 Dataset 索引的 NetLog 文件，请重新上传原始文件');
      return;
    }
    await startDatasetIndexingForFile(currentNetlogFile);
  };



  const handleExport = async () => {
    if (!result) return;
    try {
      assertWorkerResultCurrent(result);
      const { exportReport } = await import('./parsers/netlog/diagnosis');
      const report = exportReport(result, { ipRoutingConclusions });
      if (resultRef.current !== result) return;
      assertWorkerResultCurrent(result);
      openExportPreview({
        filename: `netlog-analysis-report-${Date.now()}.md`,
        mime: 'text/markdown;charset=utf-8',
        text: report,
        formatLabel: 'Markdown',
        scopeLabel: '当前 NetLog 分析结果：诊断报告',
      });
    } catch {
      message.error('报告模块暂时无法加载，分析数据已保留，请重试导出。');
    }
  };

  const handleExportJSON = () => {
    if (!result) return;
    try { assertWorkerResultCurrent(result); } catch (error) {
      message.error(safeErrorMessage(error));
      return;
    }
    const generatedAt = new Date();
    openExportPreview({
      filename: `netlog-analysis-${Date.now()}.json`,
      mime: 'application/json;charset=utf-8',
      text: buildNetlogJsonExport(result, generatedAt),
      formatLabel: 'JSON',
      scopeLabel: '当前 NetLog 分析结果：结构化分析数据',
    });
  };

  const handleExportCSV = () => {
    if (!result) return;
    try { assertWorkerResultCurrent(result); } catch (error) {
      message.error(safeErrorMessage(error));
      return;
    }
    openExportPreview({
      filename: `netlog-requests-${Date.now()}.csv`,
      mime: 'text/csv;charset=utf-8',
      text: buildNetlogCsvExport(result),
      formatLabel: 'CSV',
      scopeLabel: '当前 NetLog 分析结果：请求列表',
    });
  };

  const handleExportExpertEvidence = async () => {
    if (!result || exportingExpertEvidence) return;

    setExportingExpertEvidence(true);
    try {
      assertWorkerResultCurrent(result);
      const analysisId = netlogDataset.status === 'ready' ? netlogDataset.analysisId : undefined;
      const datasetReady = Boolean(analysisId);
      const states = analysisId
        ? await Promise.all([
          getNetlogDnsStateInWorker({ analysisId }),
          getNetlogProxyStateInWorker({ analysisId }),
          getNetlogQuicStateInWorker({ analysisId }),
          getNetlogHttp2StateInWorker({ analysisId }),
          getNetlogSocketsStateInWorker({ analysisId }),
          getNetlogCacheStateInWorker({ analysisId }),
          getNetlogAltSvcStateInWorker({ analysisId }),
          getNetlogStreamPoolStateInWorker({ analysisId }),
          getNetlogReportingStateInWorker({ analysisId }),
          getNetlogTimelineStateInWorker({ analysisId }),
          getNetlogModulesStateInWorker({ analysisId }),
          getNetlogPrerenderStateInWorker({ analysisId }),
        ])
        : undefined;

      const { buildNetlogExpertEvidencePackage } = await import('./diagnosis/shared/netlogExpertEvidenceExport');
      const report = buildNetlogExpertEvidencePackage({
        result,
        analysisId,
        datasetReady,
        dnsState: states?.[0],
        proxyState: states?.[1],
        quicState: states?.[2],
        http2State: states?.[3],
        socketsState: states?.[4],
        cacheState: states?.[5],
        altSvcState: states?.[6],
        streamPoolState: states?.[7],
        reportingState: states?.[8],
        timelineState: states?.[9],
        modulesState: states?.[10],
        prerenderState: states?.[11],
      });

      if (resultRef.current !== result) return;
      assertWorkerResultCurrent(result);
      openExportPreview({
        filename: `netlog-expert-evidence-${Date.now()}.md`,
        mime: 'text/markdown;charset=utf-8',
        text: report,
        formatLabel: 'Markdown',
        scopeLabel: datasetReady
          ? '当前 NetLog 分析结果：完整专家证据包'
          : '当前 NetLog 分析结果：summary-only 专家证据包',
      });
      if (!datasetReady) message.warning('Dataset 尚未就绪，预览为 summary-only 证据包');
    } catch (error) {
      message.error(`专家证据包导出失败：${safeErrorMessage(error)}`);
    } finally {
      setExportingExpertEvidence(false);
    }
  };

  const tabItems = [
    {
      key: 'conclusion',
      label: <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MedicineBoxOutlined />结论与行动</span>,
      children: result ? (
        <ConclusionActionTab
          result={result}
          events={events}
          dataset={netlogDataset}
          harResult={combinedLinked && !independentNetlogReport ? harResult : null}
          onUploadMissingFile={handleSecondaryFileLoaded}
          onNavigate={(tab, subTab) => {
            setActiveTab(tab);
            setActiveSubTab(subTab);
            writeHash(buildAppHash('netlog', tab, subTab));
          }}
        />
      ) : null,
    },
    { key: 'requests', label: <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><GlobalOutlined />请求详情</span>, children: result ? <NetLogRequestList result={result} /> : null },
    {
      key: 'evidence',
      label: <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><RadarChartOutlined />证据链</span>,
      children: result ? (
        <EvidenceChainTab
          result={result}
          events={events}
          harResult={combinedLinked ? harResult : null}
          onUploadMissingFile={handleSecondaryFileLoaded}
          onLookupConclusionsChange={setIpRoutingConclusions}
          dataset={netlogDataset}
          combinedEnabled={combinedLinked}
        />
      ) : null,
    },
    {
      key: 'expert',
      label: <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><CodeOutlined />专家分析</span>,
      children: result ? (
        <ExpertAnalysisTab
          result={result}
          events={events}
          urlRequests={result.urlRequests}
          activeSubTab={activeSubTab}
          networkModule={networkModule}
          onNetworkModuleChange={setNetworkModule}
          dataset={netlogDataset}
          canStartDatasetIndexing={Boolean(currentNetlogFile && useWorker)}
          onStartDatasetIndexing={handleStartDatasetIndexing}
          onNavigateToSource={(sourceId) => {
            setActiveSubTab('events');
            writeHash(buildAppHash('netlog', 'expert', 'events'));
            navigateTo({
              tab: 'expert',
              filters: { sourceId: String(sourceId) },
              source: '源链路',
              reason: '查看 source 事件',
            });
          }}
          onNavigateToSourceChain={(sourceId) => {
            setActiveSubTab('events');
            writeHash(buildAppHash('netlog', 'expert', 'events'));
            navigateTo({
              tab: 'expert',
              filters: { sourceChainId: String(sourceId) },
              source: '源链路',
              reason: '查看 source chain 事件',
            });
          }}
        />
      ) : null,
    },
    {
      key: 'raw',
      label: <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><FileSearchOutlined />原始事件 / 证据查询</span>,
      children: netlogDataset.status === 'ready' && netlogDataset.analysisId ? (
        <Suspense fallback={<LazyFallback text="正在加载 Dataset Raw Evidence..." />}>
          <DatasetRawEvidenceExplorer analysisId={netlogDataset.analysisId} fileName="NetLog Dataset Raw Evidence" result={result || undefined} />
        </Suspense>
      ) : result?.largeFileMode ? (
        <div style={{ padding: 24, borderRadius: 12, background: 'var(--bg-elevated)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
          <h3 style={{ marginTop: 0, color: 'var(--text-primary)' }}>大文件摘要 fallback 已启用</h3>
          <p>
            已完整扫描文件并生成诊断摘要；当前首屏仅展示关键证据样本，未在主线程缓存完整 rawData。
            完整事件分页查询、Event detail、Data Loaded/DNS 状态视图和 Raw Evidence 虚拟树将在 Dataset 模式中提供。
          </p>
          <p>
            Dataset 状态：{netlogDataset.status === 'fallback' ? '摘要 fallback' : netlogDataset.status}
            {netlogDataset.error ? `（${netlogDataset.error}）` : ''}
          </p>
          <p style={{ marginBottom: 0 }}>
            已读取 {(result.largeFileMode.bytesRead / 1024 / 1024).toFixed(1)}MB，
            解析事件 {result.largeFileMode.parsedEvents.toLocaleString()} 条，
            跳过异常事件 {result.largeFileMode.skippedEvents.toLocaleString()} 条。
          </p>
        </div>
      ) : (rawUploadDataByType.netlog || rawDataIdByType.netlog) ? (
        <Suspense fallback={<LazyFallback text="正在加载原始数据模块..." />}>
          <RawEvidenceExplorer
            rawData={rawUploadDataByType.netlog}
            rawDataId={rawDataIdByType.netlog}
            fileName="NetLog 原始数据"
            sourceType="netlog"
            result={result || undefined}
          />
        </Suspense>
      ) : null,
    },
  ];

  const activeNetlogContent = tabItems.find(item => item.key === activeTab)?.children || tabItems[0].children;
  const sidebarModule = networkSidebarGroups[networkModule] ?? networkModule;
  const activeNetlogNavKey = activeTab === 'expert'
    ? (activeSubTab ? Object.keys(netlogExpertShortcuts).find(key => {
        const shortcut = netlogExpertShortcuts[key];
        return shortcut.subTab === activeSubTab && shortcut.module === (activeSubTab === 'network-state' ? sidebarModule : undefined);
      }) ?? activeTab : activeTab)
    : activeTab;
  const datasetNavStatus = netlogDataset.status === 'ready' ? '已就绪'
    : netlogDataset.status === 'importing' ? '索引中'
    : netlogDataset.status === 'error' ? '索引失败'
    : currentNetlogFile && useWorker ? '待索引' : '未索引';
  const netlogNavItems: ResultWorkbenchNavItem[] = [
    { key: 'conclusion', label: '结论与行动', displayLabel: '诊断概览', icon: <FileSearchOutlined />, group: '优先定位' },
    { key: 'sidebar-data-loaded', label: 'Data Loaded', icon: <DatabaseOutlined />, group: '优先定位', status: datasetNavStatus },
    { key: 'requests', label: '请求详情', displayLabel: '请求生命周期', icon: <SwapOutlined />, group: '优先定位', count: result?.urlRequests.length },
    { key: 'sidebar-events', label: '事件列表', icon: <UnorderedListOutlined />, group: '优先定位' },
    { key: 'sidebar-source-chain', label: 'Source Chain', icon: <LinkOutlined />, group: '优先定位' },
    { key: 'evidence', label: '证据链', icon: <RadarChartOutlined />, group: '优先定位' },
    { key: 'raw', label: '原始事件', displayLabel: '原始证据', icon: <FileTextOutlined />, group: '优先定位', count: result?.totalEvents.toLocaleString() },
    { key: 'sidebar-dns', label: 'DNS / Resolver', icon: <GlobalOutlined />, group: '分层核验' },
    { key: 'sidebar-proxy', label: '代理 / PAC', icon: <DeploymentUnitOutlined />, group: '分层核验' },
    { key: 'sidebar-sockets', label: 'Sockets / 缓存', icon: <ApiOutlined />, group: '分层核验' },
    { key: 'sidebar-security', label: 'SSL / TLS', icon: <LockOutlined />, group: '分层核验' },
    { key: 'sidebar-http2', label: 'HTTP/2 / QUIC', icon: <ApartmentOutlined />, group: '分层核验' },
    { key: 'expert', label: '专家分析', icon: <CodeOutlined />, group: '更多专家视图' },
  ];
  for (const item of EXPERT_SEGMENT_ITEMS) {
    if (['timeline', 'performance', 'baseline', 'report'].includes(item.key)) {
      netlogNavItems.push({ ...item, key: `sidebar-${item.key}`, group: '更多专家视图' });
    }
  }
  for (const [key, label] of [
    ['alt-svc', 'Alt-Svc'], ['stream-pool', 'Stream Pool'], ['reporting', 'Reporting'],
    ['modules', 'Modules'], ['prerender', 'Prerender'],
  ]) {
    netlogNavItems.push({ key: `sidebar-${key}`, label, icon: <DeploymentUnitOutlined />, group: '其他网络状态' });
  }

  const reportActions = <>
    {result && harResult && <>
      <Button disabled={!!sourceUpdateStatus} onClick={() => { setCombinedLinked(previous => !previous); setIndependentNetlogReport(false); }}>
        {combinedLinked ? '解除当前快捷 Combined' : '重新建立当前快捷 Combined'}
      </Button>
      <Button onClick={() => openReport('har')}>HAR 独立报告</Button>
      <Button onClick={() => openReport('netlog')}>NetLog 独立报告</Button>
      <Dropdown menu={{ items: [
        { key: 'har', label: '替换 HAR', onClick: () => {
          if (sourceUpdateRef.current) return;
          sourceUpdateKindRef.current = 'har'; sourceUpdateInputRef.current?.click();
        } },
        { key: 'netlog', label: '替换 NetLog', onClick: () => {
          if (sourceUpdateRef.current) return;
          sourceUpdateKindRef.current = 'netlog'; sourceUpdateInputRef.current?.click();
        } },
      ] }}>
        <Button disabled={!!sourceUpdateStatus} title="仅更新所选来源；提交前取消或失败会保留原数据">更新来源 <DownOutlined /></Button>
      </Dropdown>
      <input ref={sourceUpdateInputRef} type="file" hidden aria-label="选择更新来源文件" onChange={event => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void handleSourceUpdateFile(file);
      }} />
    </>}
    <Button icon={<ReloadOutlined />} onClick={handleReset}
      className="app-header-secondary-action result-navigation__compact-action" aria-label="重新上传" title="重新上传">
      <span className="result-navigation__action-label">重新上传</span>
    </Button>
    {fileType === 'netlog' && <Dropdown menu={{ items: [
      { key: 'md', label: 'Markdown 报告', icon: <FileTextOutlined />, onClick: handleExport },
      { key: 'expert-evidence', label: exportingExpertEvidence ? '专家证据包生成中...' : '专家证据包', icon: <FileSearchOutlined />, onClick: handleExportExpertEvidence, disabled: exportingExpertEvidence },
      { key: 'json', label: 'JSON 数据', icon: <CodeOutlined />, onClick: handleExportJSON },
      { key: 'csv', label: 'CSV 请求列表', icon: <UnorderedListOutlined />, onClick: handleExportCSV },
    ] }}>
      <Button type="primary" icon={<DownloadOutlined />}
        className="app-header-export-action result-navigation__compact-action" aria-label="导出报告" title="导出报告">
        <span className="result-navigation__action-label">导出报告 <DownOutlined /></span>
      </Button>
    </Dropdown>}
  </>;

  if (releasing) return home ? <Layout className="app-shell home-workspace">
    <Header className="app-header"><h1>浏览器诊断工作台</h1></Header>
    <Content><div className="home-body">{fileRail}<div className="upload-page-shell">
      <Alert type="info" message="当前文件已进入释放流程，完成后可继续导入；未完成时可在文件菜单重试。" />
      {taskPanel}
    </div></div></Content>
  </Layout> : null;

  const renderPage = (navigation?: ReactNode) => (
    <ErrorBoundary onReset={handleReset}>
      <LoadingOverlay visible={loading} phase={loadingText} message="请稍候，正在提取事件、统计指标和诊断信息" />
      <Layout className={`app-shell${!hasData || home ? ' home-workspace' : ''}${hasData && !home && fileType === 'netlog' ? ' netlog-page' : ''}`}>
      {exportPreview}
      <Header className="app-header">
        <div className="app-header-title">
          <div className="app-header-mark" aria-hidden="true">
            <RadarChartOutlined />
          </div>
          <div className="app-header-copy">
            <h1>浏览器诊断工作台</h1>
            <div>
              {traceEnabled
                ? '本地分析网络请求、页面性能与服务端日志'
                : '本地分析网络请求与服务端日志'}
            </div>
          </div>
        </div>

        <div className="app-header-actions">
          <Button
            icon={mode === 'dark' ? <SunOutlined /> : <MoonOutlined />}
            onClick={toggleTheme}
            className="app-header-theme-toggle"
            title={mode === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
          >
            {mode === 'dark' ? '浅色' : '深色'}
          </Button>
        </div>
      </Header>
      {hasData && !home ? navigation : null}

      <DiagnosisReadingProvider owner={(fileType === 'har' ? harResult : fileType === 'netlog' ? result : fileType === 'log' ? logResult : traceResult) ?? undefined}>
      <Content className="app-content">
        {navigationError ? <Alert type="warning" showIcon message={navigationError} /> : null}
        {hasData && (fileType === 'har' || fileType === 'trace' || fileType === 'log') && historyDepth > 0 ? (
          <Button type="text" icon={<ArrowLeftOutlined />} onClick={navigateBack}>{backLabel || '返回原位置'}</Button>
        ) : null}
        {sourceUpdateStatus && (
          <div role="status">
            {sourceUpdateStatus === 'preparing' ? sourceUpdateProgress
              : sourceUpdateStatus === 'confirming' ? '正在确认更新结果；暂缓清空来源'
                : '更新结果尚未确认；暂缓清空，避免删除待核对的来源。另一来源的查询和导出仍可使用。'}
            {sourceUpdateStatus === 'preparing'
              ? <Button onClick={cancelSourceUpdate}>取消更新</Button>
              : <Button disabled={sourceUpdateStatus === 'confirming'} onClick={() => {
                const update = sourceUpdateRef.current;
                if (update?.phase === 'unconfirmed') void confirmSourceUpdate(update, true);
              }}>核对更新结果</Button>}
          </div>
        )}
        {!hasData || home ? (
          <div className="home-body">
            {fileRail}
            <div className="upload-page-shell">
            <div className="home-content-heading">
              <div><h1>导入记录，开始诊断</h1><p>先确认文件与问题，再查看结果和原始证据。</p></div>
              <div className="upload-trust-state">
                <SafetyCertificateOutlined aria-hidden="true" />
                <span><strong>仅在本机处理</strong><small>文件不会上传服务器</small></span>
              </div>
            </div>
            <UploadEntry
              traceEnabled={traceEnabled}
              state={intake.state}
              parserMode={parserMode}
              onParserModeChange={(nextMode) => {
                setParserMode(nextMode);
              }}
              onFilesSelected={handleIntakeFiles}
              onConfirm={parserId => onQueueConfirm?.(sessionId, parserId)}
              onReset={cancelIntake}
              onCancel={cancelIntake}
              onContinue={() => {
                // Only the user's explicit action leaves the task page. The
                // intake controller can publish queued results in the background.
                onOpenReport?.(sessionId);
                void intake.continueToResult();
              }}
              taskPanel={taskPanel}
            />

            <div className="home-support-grid">
              <IpLookupPanel />
              <UploadGuideLinks />
            </div>
            </div>
          </div>
        ) : fileType === 'trace' && traceResult ? null
        : fileType === 'har' && harResult ? (
          <>
            <Suspense fallback={<LazyFallback text="正在加载 HAR 页面..." />}>
              <HarResultPage
                result={harResult}
                fileSize={harFileSize}
                rawData={rawUploadDataByType.har}
                rawDataId={rawDataIdByType.har}
                appendContent={!result ? (
                  <div className="secondary-upload-panel har-append-panel">
                    <div className="secondary-upload-panel__heading">
                      <RadarChartOutlined />
                      <span>主动快捷配对：追加 NetLog，增强浏览器网络栈判断</span>
                    </div>
                    <p>
                      当前已加载 HAR。追加上传同一次问题复现导出的 NetLog 文件后，将自动进入 NetLog「结论与行动」，并可在「证据链」查看 HAR 与 NetLog 的关联证据。
                    </p>
                    <UploadZone onFileLoaded={handleSecondaryFileLoaded} compact />
                  </div>
                ) : null}
                activeTab={activeTab}
                onTabChange={(key) => {
                  setActiveTab(key);
                  setActiveSubTab(undefined);
                  writeHash(buildAppHash('har', key));
                }}
              />
            </Suspense>
          </>
        ) : fileType === 'log' && logResult ? null : (
          <ResultWorkbenchShell
            parser="netlog"
            parserLabel="NetLog"
            statusLabel={netlogDataset.status === 'ready' ? '全量索引可用' : '本地分析结果'}
            activeKey={activeNetlogNavKey}
            items={netlogNavItems}
            onChange={handleNetlogTabChange}
            reliabilitySummary={<FileReliabilitySummary report={result?.qualityReport}
              onOpen={result?.qualityReport ? () => setNetlogQualityOpen(true) : undefined} />}
          >
            {historyDepth > 0 ? (
              <Button
                type="text"
                icon={<ArrowLeftOutlined />}
                onClick={navigateBack}
                className="netlog-evidence-back"
              >
                {backLabel || '返回上一证据位置'}
              </Button>
            ) : null}
            {activeTab === 'conclusion' && <AnalysisDisclaimer variant="netlog" title="分析边界" />}
            <div className="netlog-workbench-content">
              {activeNetlogContent}
            </div>
            {activeTab === 'conclusion' && result ? (
              <section className="netlog-session-summary" aria-label="会话概览">
                <div className="netlog-session-summary__heading">
                  <span>SESSION SUMMARY</span>
                  <strong>会话概览</strong>
                </div>
                <SummaryCards result={result} onNavigate={(tab, search) => {
                  if (search) {
                    navigateTo({
                      tab,
                      filters: search === 'net_error' ? { errorOnly: true } : { keyword: search },
                      source: '概览卡片',
                      reason: '点击摘要卡片',
                    });
                    return;
                  }
                  handleNetlogTabChange(tab);
                }} />
              </section>
            ) : null}
            {result?.qualityReport && <Modal title="NetLog 文件质量报告" open={netlogQualityOpen}
              onCancel={() => setNetlogQualityOpen(false)} footer={null} destroyOnHidden width={760}
              styles={{ body: { maxHeight: '65vh', overflowY: 'auto' } }}>
              <FileQualityPanel report={result.qualityReport} onLocate={location => {
                setNetlogQualityOpen(false);
                navigateTo({
                  tab: netlogDataset.status === 'ready' ? 'expert/events' : 'raw', fileType: 'netlog',
                  targetFile: getFileIdentity(result), filters: { paramField: location.jsonPath },
                  ...(location.eventId === undefined ? {} : { scrollTo: { type: 'event', id: location.eventId } }),
                });
              }} />
            </Modal>}
          </ResultWorkbenchShell>
        )}
        {/* File-task home is a reversible visit. Retain the Trace interaction
            store and CPU controls while another independent file is imported. */}
        {fileType === 'trace' && traceResult && (
          <div hidden={home}>
            <Suspense fallback={<LazyFallback text="正在加载 Trace 页面..." />}>
              <TraceResultPage
                result={traceResult}
                workbenchClient={traceWorkbenchClient ?? undefined}
                activeTab={resolveTraceTab(activeTab)}
                onTabChange={(tab) => {
                  setActiveTab(tab);
                  setActiveSubTab(undefined);
                  writeHash(buildAppHash('trace', tab));
                }}
              />
            </Suspense>
          </div>
        )}
        {fileType === 'log' && logResult && (
          <div hidden={home}>
            <Suspense fallback={<LazyFallback text="正在加载日志页面..." />}>
              <LogResultPage
                result={logResult}
                activeTab={activeTab}
                onTabChange={(key) => {
                  setActiveTab(key);
                  setActiveSubTab(undefined);
                  writeHash(buildAppHash('log', key));
                }}
              />
            </Suspense>
          </div>
        )}
      </Content>
      </DiagnosisReadingProvider>

      {/* Back to Top Button */}
      {showBackTop && (
        <FloatButton
          icon={<VerticalAlignTopOutlined />}
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          style={{
            position: 'fixed',
            right: 32,
            bottom: 32,
            zIndex: 999,
          }}
          tooltip="回到顶部"
        />
      )}
    </Layout>
    </ErrorBoundary>
  );
  const resultNavigationState: ResultNavigationState = {
    actions: reportActions,
    currentKey: `${sessionId}:${fileType}`,
    files: (['har', 'netlog', 'trace', 'log'] as const).filter(type => navigationFiles[type]).map(type => ({
      key: `${sessionId}:${type}`, type,
      name: type === 'har' || type === 'netlog' ? sourceNames[type] ?? `${type} 文件` : initialFile?.name ?? intakeFileRef.current?.name ?? `${type} 文件`,
      open: () => openReport(type),
    })),
  };
  return sessionNavigation ? sessionNavigation(resultNavigationState, renderPage) : renderPage();
};

interface LocalFileSession {
  id: string;
  file?: File;
  status: string;
  hasData: boolean;
  hash: string;
  parserMode?: ParserMode;
  fileName?: string;
  error?: string;
  format?: FileParserId;
  started?: boolean;
  intakeRun?: number;
  resumeParserId?: FileParserId;
}

const taskStatusLabels: Record<string, string> = {
  idle: '待选择', probing: '识别格式', 'awaiting-confirmation': '待确认格式',
  validating: '校验中', parsing: '解析中', ready: '结果就绪',
  completed: '已完成', failed: '失败',
  'cancel-requested': '已请求取消',
  queued: '排队中', cancelled: '已取消',
};

const App: React.FC = () => {
  const [sessions, commitSessions] = useState<LocalFileSession[]>([
    { id: 'current', status: 'idle', hasData: false, hash: '' },
  ]);
  const sessionsRef = useRef(sessions);
  // Reserve admissions synchronously, including reentrant drops before React
  // commits. React receives only accepted sessions, never the rejected batch.
  const setSessions = useCallback((update: (previous: LocalFileSession[]) => LocalFileSession[]) => {
    const next = update(sessionsRef.current);
    sessionsRef.current = next;
    commitSessions(next);
  }, []);
  const [batchOverflow, setBatchOverflow] = useState<{ accepted: number; rejected: number }>();
  const [activeId, setActiveId] = useState('current');
  const resultNavigationFocus = useRef(false);
  usePageLeaveWarning(sessions.some(session => session.hasData));
  const [home, setHome] = useState(false);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const homeRef = useRef(home);
  homeRef.current = home;
  const [relationshipActive, setRelationshipActive] = useState(false);
  const [sourcesBySession, setSourcesBySession] = useState<Record<string, RelationshipSource[]>>({});
  const [relationshipHost, setRelationshipHost] = useState<HTMLDivElement | null>(null);
  const [currentGeneration, setCurrentGeneration] = useState(0);
  const [releaseTarget, setReleaseTarget] = useState<string>();
  const reuploadRelease = useRef<string | undefined>(undefined);
  const reuploadPending = useRef(false);
  const [releaseStates, setReleaseStates] = useState<Record<string, { status: 'releasing' | 'deferred' | 'failed'; detail?: string }>>({});
  const releaseStatesRef = useRef(releaseStates);
  releaseStatesRef.current = releaseStates;
  const releaseControls = useRef(new Map<string, FileReleaseControl>());
  const registerRelease = useCallback((id: string, control: FileReleaseControl | undefined) => {
    if (control) releaseControls.current.set(id, control);
    else releaseControls.current.delete(id);
  }, []);
  const reportSources = useCallback((id: string, sources: RelationshipSource[]) => {
    if (releaseStatesRef.current[id]) return;
    setSourcesBySession(previous => {
      const old = previous[id] ?? [];
      if (old.length === sources.length && old.every((source, index) =>
        source.result === sources[index].result && source.name === sources[index].name
        && source.navigate === sources[index].navigate && source.back === sources[index].back
        && source.openReport === sources[index].openReport)) return previous;
      return { ...previous, [id]: sources };
    });
  }, []);
  const nextId = useRef(0);
  const independentInput = useRef<HTMLInputElement>(null);
  const [pipeline, setPipeline] = useState<string>();
  const pipelineRef = useRef<string | undefined>(undefined);
  const currentIntakeReserved = useRef(false);
  const busy = Object.values(releaseStates).some(state => state.status === 'releasing')
    || Boolean(pipeline)
    || sessions.some(session => !releaseStates[session.id]
      && !['idle', 'completed', 'failed', 'awaiting-confirmation', 'cancelled', 'queued', 'cancel-requested', 'ready'].includes(session.status));
  const report = useCallback((id: string, status: string, hasData: boolean, hash: string, parserMode: ParserMode, fileName?: string, error?: string, format?: FileParserId) => {
    if (releaseStatesRef.current[id]) return;
    setSessions(previous => previous.map(session => session.id !== id
      || session.status === 'queued' || (session.file && status === 'idle' && session.status === 'probing')
      || (session.status === status && session.hasData === hasData && session.hash === hash && session.parserMode === parserMode && session.fileName === fileName && session.error === error && (!format || session.format === format))
      ? session : { ...session, status, hasData, hash, parserMode, fileName, error, format: format ?? session.format }));
  }, [setSessions]);
  const settleIntake = useCallback((id: string, run: number) => {
    if (pipelineRef.current !== `${id}:${run}`) return;
    pipelineRef.current = undefined;
    setPipeline(undefined);
  }, []);
  useEffect(() => {
    if (pipelineRef.current || Object.values(releaseStates).some(state => state.status === 'releasing')) return;
    const next = sessionsRef.current.find(session => session.status === 'queued');
    if (!next) return;
    const run = (next.intakeRun ?? 0) + 1;
    pipelineRef.current = `${next.id}:${run}`;
    setPipeline(pipelineRef.current);
    setSessions(previous => previous.map(session => session.id === next.id
      ? { ...session, started: true, intakeRun: run, status: 'probing' } : session));
  }, [sessions, pipeline, releaseStates, setSessions]);
  const queueConfirm = useCallback((id: string, parserId: FileParserId) => {
    setSessions(previous => {
      // Confirmation re-enters the same queue as newly registered files.
      const waiting = previous.filter(session => session.status === 'queued').length;
      const full = waiting >= MAX_ANALYSIS_HEAVY_WAITING + (pipelineRef.current ? 0 : 1);
      return previous.map(session => session.id === id
        && (session.status === 'awaiting-confirmation' || session.status === 'failed')
        ? { ...session, status: full ? session.status : 'queued', resumeParserId: parserId,
          format: parserId,
          error: full ? 'resource-stop：重解析等候队列已满，文件和所选格式已保留；请等待或取消排队任务后再次确认' : undefined } : session);
    });
  }, [setSessions]);
  const select = (id: string) => {
    if (releaseStates[id]) return;
    reuploadPending.current = false;
    reuploadRelease.current = undefined;
    setHome(false);
    setRelationshipActive(false);
    setActiveId(id);
  };
  const addIndependentFiles = useCallback((files: File[], parserMode?: ParserMode, fromMainUpload = false) => {
    if (!files.length) return;
    const replacement = fromMainUpload && reuploadPending.current;
    reuploadPending.current = false;
    if (!fromMainUpload) reuploadRelease.current = undefined;
    const previous = sessionsRef.current;
    const waiting = previous.filter(session => session.status === 'queued').length;
    const limit = MAX_ANALYSIS_HEAVY_WAITING + (pipelineRef.current ? 0 : 1);
    const accepted = files.slice(0, Math.max(0, limit - waiting));
    const rejected = files.length - accepted.length;
    setBatchOverflow(rejected ? { accepted: accepted.length, rejected } : undefined);
    const emptyCurrent = !currentIntakeReserved.current && previous.find(session => session.id === 'current' && !session.file && !session.hasData && session.status === 'idle');
    const entries: LocalFileSession[] = accepted.map((file, index) => ({
      id: emptyCurrent && index === 0 ? 'current' : `file-session-${++nextId.current}`,
      file, parserMode, fileName: file.name, status: 'queued', hasData: false, hash: '',
    }));
    if (entries.length) {
      if (emptyCurrent) currentIntakeReserved.current = true;
      setSessions(previous => [...previous.filter(session => !entries.some(entry => entry.id === session.id)), ...entries]);
    }
    // Keep the running owner's controls visible when appending; a batch remains
    // on the task page while independently accepted reports become available.
    const openReupload = replacement && entries.length === 1 && files.length === 1 && !pipelineRef.current;
    if (!entries.length || pipelineRef.current || files.length > 1 || (home && emptyCurrent && !openReupload)) {
      setHome(true);
      setActiveId('current');
    } else {
      setHome(false);
      setActiveId(entries[0].id);
    }
    setRelationshipActive(false);
  }, [home, setSessions]);
  const addMainUploadFiles = useCallback((files: File[], parserMode: ParserMode) => {
    addIndependentFiles(files, parserMode, true);
  }, [addIndependentFiles]);
  const cancelSession = (session: LocalFileSession) => {
    if (session.status === 'queued') {
      setSessions(previous => previous.map(item => item.id === session.id ? { ...item, status: 'cancelled' } : item));
      if (session.started) releaseControls.current.get(session.id)?.cancel();
    } else releaseControls.current.get(session.id)?.cancel();
  };
  const taskSessions = sessions.filter(session => session.file || session.fileName || session.hasData || session.status !== 'idle');
  const sessionName = (session: LocalFileSession) => session.fileName ?? session.file?.name ?? '待选择文件';
  const sessionFileType = (session: LocalFileSession) => session.hasData
    ? parseAppHash(session.hash)?.fileType
    : session.format && fileTypeByParser[session.format];
  const sessionFormat = (session: LocalFileSession, type?: FileType) => {
    if (type) return type === 'log' ? 'GO LOG' : type.toUpperCase();
    if (session.hasData) return '文件';
    return session.status === 'failed' ? '未知格式' : session.status === 'awaiting-confirmation' ? '待确认' : '待识别';
  };
  const releaseFile = async (id: string) => {
    if (releaseStatesRef.current[id]?.status === 'releasing') return;
    const control = releaseControls.current.get(id);
    if (!control) {
      if (reuploadRelease.current === id) reuploadRelease.current = undefined;
      if (sessions.some(session => session.id === id && !session.started && ['failed', 'cancelled'].includes(session.status))) {
        setReleaseTarget(undefined);
        setSessions(previous => previous.filter(session => session.id !== id));
      }
      return;
    }
    const blockedReason = control.blockedReason();
    if (blockedReason) {
      if (reuploadRelease.current === id) reuploadRelease.current = undefined;
      message.warning(blockedReason);
      return;
    }
    setReleaseTarget(undefined);
    setHome(true);
    setRelationshipActive(false);
    setActiveId('current');
    setReleaseStates(previous => ({ ...previous, [id]: { status: 'releasing' } }));
    setSourcesBySession(previous => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    try {
      const released = await control.release();
      if (!released) {
        if (reuploadRelease.current === id) reuploadRelease.current = undefined;
        setReleaseStates(previous => ({ ...previous, [id]: { status: 'deferred', detail: '仍有查询占用资源，释放尚未完成。请稍后重试。' } }));
        return;
      }
      if (reuploadRelease.current === id) {
        reuploadPending.current = true;
        reuploadRelease.current = undefined;
      }
      setSessions(previous => id === 'current'
        ? previous.map(session => session.id === id ? { id: 'current', status: 'idle', hasData: false, hash: '' } : session)
        : previous.filter(session => session.id !== id));
      if (id === 'current') {
        currentIntakeReserved.current = false;
        // A different report may have been opened while the Worker release
        // was pending. Its route must not be cleared by this completion.
        if (activeIdRef.current === 'current' && homeRef.current) window.location.hash = '';
        setCurrentGeneration(previous => previous + 1);
      }
      setReleaseStates(previous => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
      message.success('文件已从本页释放');
    } catch (error) {
      if (reuploadRelease.current === id) reuploadRelease.current = undefined;
      setReleaseStates(previous => ({ ...previous, [id]: { status: 'failed', detail: safeErrorMessage(error) } }));
    }
  };
  const fileMenu = (session: LocalFileSession) => {
    const state = releaseStates[session.id];
    const canRelease = Boolean(state) || ['idle', 'completed', 'failed', 'awaiting-confirmation', 'cancelled'].includes(session.status);
    return <Dropdown trigger={['click']} menu={{ items: [{
      key: 'release', label: state ? '重试释放' : '释放文件', danger: true,
      disabled: busy || !canRelease,
      onClick: () => state ? void releaseFile(session.id) : setReleaseTarget(session.id),
    }] }}>
      <button type="button" className="file-actions-menu" aria-label={`${sessionName(session)} 文件操作`} disabled={state?.status === 'releasing'}>
        <MoreOutlined aria-hidden="true" />
      </button>
    </Dropdown>;
  };
  const taskPanel = (
    <section className="local-file-tasks" aria-label="本页文件任务">
      <h2>已导入文件与任务</h2>
      <p>普通导入保留独立报告。联合诊断由你主动建立。</p>
      <p className="home-task-limit">
        常规 HAR 与 NetLog 解析共用 <strong>{WORKER_RAW_DATA_MAX_ITEMS} 个原始证据名额</strong>。已满时，请从文件菜单释放一份再导入。
      </p>
      <button type="button" onClick={() => independentInput.current?.click()}>
        独立追加文件
      </button>
      <input ref={independentInput} type="file" multiple hidden aria-label="选择独立任务文件"
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (!files.length) return;
          const parserMode = sessions.find(session => session.id === activeId)?.parserMode;
          addIndependentFiles(files, parserMode);
        }} />
      {batchOverflow && <p role="alert">
        本次接收 {batchOverflow.accepted} 份文件；因队列已满未接收 {batchOverflow.rejected} 份。腾出名额后可重新选择；未接收文件不会自动解析。
      </p>}
      <ul>
        {taskSessions.map(session => {
          const type = sessionFileType(session);
          const release = releaseStates[session.id];
          const outcome = release ? undefined : session.status === 'completed' ? 'success' : session.status === 'failed' ? 'error' : undefined;
          return (
            <li key={session.id}>
              <span className="home-task-format">
                <FileFormatIcon type={type} />{sessionFormat(session, type)}
              </span>
              <div className="home-task-identity">
                <strong>{sessionName(session)}</strong>
                <small className="home-task-status" data-outcome={outcome} role={release ? 'status' : undefined}>
                  {outcome === 'success' && <CheckCircleOutlined aria-hidden="true" />}
                  {outcome === 'error' && <CloseCircleOutlined aria-hidden="true" />}
                  {release
                    ? release.status === 'releasing' ? '正在释放…' : release.detail
                    : taskStatusLabels[session.status] ?? session.status}
                </small>
                {session.error && <small role="alert">{session.error}</small>}
              </div>
              <button type="button" disabled={Boolean(releaseStates[session.id]) || (!session.started && Boolean(session.file))} aria-current={!home && activeId === session.id ? 'page' : undefined}
                onClick={() => select(session.id)}>
                {session.hasData ? '打开报告' : '查看任务'}
              </button>
              {session.hasData && sourcesBySession[session.id]?.length > 0 && <button type="button" disabled={Boolean(releaseStates[session.id])} onClick={() => {
                const source = sourcesBySession[session.id][0];
                source.navigate({ fileType: source.type, tab: source.type === 'har' ? 'raw-evidence' : 'raw', targetFile: source.identity });
                select(session.id);
              }}>回查证据</button>}
              {!session.hasData && ['queued', 'probing', 'validating', 'parsing', 'ready', 'awaiting-confirmation'].includes(session.status)
                && <button type="button" onClick={() => cancelSession(session)}>取消任务</button>}
              {fileMenu(session)}
            </li>
          );
        })}
      </ul>
      {!taskSessions.length && <p className="home-empty-tasks">尚未导入文件。选择或拖入文件后，这里显示真实任务与进度。</p>}
      <small>任务和文件只保留在当前页面；刷新后需重新导入。</small>
    </section>
  );
  const fileRail = <aside className="home-file-rail" aria-label="当前文件导航">
    <h2>当前文件</h2>
    {!taskSessions.length && <p>尚无文件<br />从右侧导入记录</p>}
    {taskSessions.map(session => {
      const type = sessionFileType(session);
      const name = sessionName(session);
      return (
        <div key={session.id} className="home-file-item">
          <button type="button" disabled={Boolean(releaseStates[session.id]) || (!session.started && Boolean(session.file))}
            title={name} onClick={() => select(session.id)}>
            <FileFormatIcon type={type} />
            <span className="home-file-identity"><strong>{name}</strong><small>{sessionFormat(session, type)}</small></span>
          </button>
          {fileMenu(session)}
        </div>
      );
    })}
    <div className="home-file-rail-note" ref={setRelationshipHost} />
  </aside>;
  const sessionNavigation = (state: ResultNavigationState, render: (navigation: ReactNode) => ReactElement) => {
    const files = sessions.flatMap<ResultFileOption>(session => {
      if (session.id === activeId) return state.files;
      if (!session.hasData) return [];
      const sources = sourcesBySession[session.id] ?? [];
      if (sources.length) return sources.map(source => ({
        key: `${session.id}:${source.type}`, name: source.name, type: source.type,
        disabled: Boolean(releaseStates[session.id]),
        open: () => { source.openReport?.(); select(session.id); },
      }));
      const type = parseAppHash(session.hash)?.fileType ?? 'netlog';
      return [{ key: `${session.id}:${type}`, name: sessionName(session), type,
        disabled: Boolean(releaseStates[session.id]), open: () => select(session.id) }];
    });
    return render(<ResultNavigation {...state} files={files} focusRequest={resultNavigationFocus}
      onHome={() => { setHome(true); setRelationshipActive(false); setActiveId('current'); }} />);
  };
  return (
    <>
      {releaseTarget && <Modal title="释放文件" open onCancel={() => { reuploadRelease.current = undefined; setReleaseTarget(undefined); }}
        onOk={() => releaseTarget && void releaseFile(releaseTarget)} okText="确认释放" cancelText="取消"
        okButtonProps={{ danger: true, variant: 'outlined' }}>
        <p>释放以下文件在本页的解析结果、原始证据和资源，并解除涉及它的联合诊断或 A/B 关系。磁盘上的文件保留；之后可重新导入。</p>
        <ul>{(sourcesBySession[releaseTarget ?? '']?.length
          ? sourcesBySession[releaseTarget ?? ''].map(source => source.name)
          : sessions.filter(session => session.id === releaseTarget).map(sessionName)).map((name, index) => <li key={index}>{name}</li>)}</ul>
        {(sourcesBySession[releaseTarget ?? '']?.length ?? 0) > 1 && <p>这两份来源属于同一个快捷配对任务，将一起释放。</p>}
      </Modal>}
      {sessions.map(session => (
        <div key={session.id === 'current' ? `current-${currentGeneration}` : session.id} data-local-session={session.id} hidden={relationshipActive || session.id !== activeId}>
          {/* Each mounted session owns its accepted resources and NavigationProvider.
              Switching visibility does not reparse, release evidence, or pair files. */}
          {(session.id === 'current' || session.started) && <NavigationProvider>
            <AppContent sessionId={session.id} active={!relationshipActive && session.id === activeId}
              home={home && session.id === 'current'} initialFile={session.file}
              initialMode={session.parserMode}
              intakeRun={session.intakeRun} resumeParserId={session.resumeParserId}
              taskPanel={session.id === activeId ? taskPanel : undefined}
              fileRail={session.id === activeId ? fileRail : undefined}
              sessionNavigation={session.id === activeId ? sessionNavigation : undefined}
              onNewFiles={addMainUploadFiles} onIntakeSettled={settleIntake} onQueueConfirm={queueConfirm}
              onReport={report} onSources={reportSources} onReleaseControl={registerRelease} onOpenReport={select}
              onReupload={(id, paired) => {
                reuploadRelease.current = id;
                if (paired) setReleaseTarget(id);
                else void releaseFile(id);
              }} releasing={Boolean(releaseStates[session.id])} />
          </NavigationProvider>}
        </div>
      ))}
      {relationshipActive && <header className="app-header">
        <div className="app-header-title"><div className="app-header-mark" aria-hidden="true"><RadarChartOutlined /></div>
          <div className="app-header-copy"><h1>浏览器诊断工作台</h1><div>本地分析网络请求、页面性能与服务端日志</div></div>
        </div>
        <Button onClick={() => { setHome(true); setRelationshipActive(false); setActiveId('current'); }}>返回首页与文件任务</Button>
      </header>}
      <FileRelationshipsWorkbench sources={Object.values(sourcesBySession).flat()}
        releasingSessionIds={Object.keys(releaseStates)}
        home={home || (!relationshipActive && !sessions.find(session => session.id === activeId)?.hasData)}
        active={relationshipActive} busy={busy}
        homeHost={relationshipHost}
        onShow={() => { reuploadPending.current = false; reuploadRelease.current = undefined; setHome(false); setRelationshipActive(true); }}
        onVisit={select} />
    </>
  );
};

export default App;
