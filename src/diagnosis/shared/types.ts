/**
 * 统一诊断模型类型定义
 * 用于 HAR、NetLog、联合诊断的标准化输出
 */

export type DiagnosticSource = 'har' | 'netlog' | 'combined';

export type DiagnosticCategory =
  | 'dns'
  | 'proxy'
  | 'tls'
  | 'connect'
  | 'protocol'
  | 'server'
  | 'client'
  | 'performance'
  | 'cache'
  | 'compression'
  | 'security'
  | 'cors'
  | 'redirect'
  | 'network-change'
  | 'browser-queue'
  | 'quality'
  | 'unknown';

export type DiagnosticRole = 'user' | 'it' | 'backend' | 'frontend';

export type DiagnosticScopeType =
  | 'single-request'
  | 'single-domain'
  | 'multi-domain'
  | 'global'
  | 'https-only'
  | 'quic-only'
  | 'server-side'
  | 'client-side'
  | 'unknown';

export interface DiagnosticScope {
  type: DiagnosticScopeType;
  summary: string;
  affectedRequestCount?: number;
  affectedDomainCount?: number;
}

export interface DiagnosticEvidence {
  label: string;
  value: string;
  source: 'har' | 'netlog' | 'derived';
  fieldPath?: string;
  requestIds?: number[];
  sourceIds?: number[];
  eventIds?: string[];
  byteRanges?: Array<{ byteStart: number; byteEnd: number }>;
  detail?: string;
  /** 联合诊断：该证据来自哪个原始 source（用于双源融合时区分） */
  originalSource?: 'har' | 'netlog';
  /** 联合诊断：与另一源的证据是否冲突 */
  conflictWith?: string;
  /** An observed terminal field for this exact object; prose is never an outcome. */
  terminalObservation?: {
    state: 'failed' | 'succeeded';
    timeMs: number;
    clock: 'epoch' | 'relative';
    objectKey: string;
  };
}

export interface DiagnosticAction {
  role: DiagnosticRole;
  /** 排查责任方向仅用于解释，不进入用户可执行行动流程。 */
  purpose?: 'executable' | 'triage-direction';
  title: string;
  detail: string;
  command?: string;
  platform?: 'windows' | 'macos' | 'linux' | 'all';
  expectedResult?: string;
  nextIfFailed?: string;
  effort?: 'low' | 'medium' | 'high';
  risk?: 'safe' | 'needs-approval' | 'sensitive';
  rerunRequired?: Array<'har' | 'netlog' | 'both'>;
  resultImprovesMeaning?: string;
}

export type DiagnosticConfidenceLevel = 'high' | 'medium' | 'low';

export interface DiagnosticConfidenceFactor {
  label: string;
  impact: 'positive' | 'negative' | 'neutral';
  detail: string;
}

export interface DiagnosticNavigationTarget {
  tab: 'overview' | 'requests' | 'performance' | 'ssl' | 'protocol' | 'ssl-protocol' | 'diagnosis' | 'combined' | 'events' | 'source-chain' | 'raw-evidence';
  keyword?: string;
  errorCode?: string;
  errorOnly?: boolean;
  requestIds?: number[];
  sourceIds?: number[];
  eventIds?: string[];
}

export interface DiagnosticCard {
  /** Immutable evidence owners captured when this diagnosis was built. */
  evidenceFiles?: Partial<Record<'har' | 'netlog', import('../../contexts/fileIdentity').FileIdentity>>;
  id: string;
  source: DiagnosticSource;
  category: DiagnosticCategory;
  severity: 'critical' | 'warning' | 'info';
  confidence: DiagnosticConfidenceLevel;
  confidenceFactors?: DiagnosticConfidenceFactor[];
  timeRange?: { startMs: number; endMs: number; clock: 'epoch' | 'relative' };
  title: string;
  conclusion: string;
  scope: DiagnosticScope;
  evidence: DiagnosticEvidence[];
  actions: DiagnosticAction[];
  limitations?: string[];
  relatedRequestIds?: number[];
  relatedSourceIds?: number[];
  relatedEventIds?: string[];
  navigationTarget?: DiagnosticNavigationTarget;
  /** 联合诊断：该卡片融合了哪些原始 source 的证据 */
  mergedSources?: ('har' | 'netlog')[];
  /** 联合诊断：融合时发现的证据冲突提示 */
  conflictNotes?: string[];
}

/** 采集质量检查结果 */
export interface CollectionQuality {
  coverage?: import('../../parsers/shared/fileQuality').QualityScanFacts;
  sourceCoverage?: Partial<Record<'har' | 'netlog', import('../../parsers/shared/fileQuality').QualityScanFacts>>;
  source: DiagnosticSource;
  isDiagnosable: boolean;
  /** Missing records prevent absence/recovery claims about the whole capture. */
  dataIncomplete?: boolean;
  issues: {
    type: 'missing_field' | 'insufficient_data' | 'suspicious_pattern' | 'incomplete_capture';
    severity: 'warning' | 'info';
    message: string;
    detail?: string;
  }[];
  missingFields?: string[];
  recommendations?: string[];
}

/** 诊断结果汇总 */
export interface DiagnosisSummary {
  cards: DiagnosticCard[];
  quality: CollectionQuality;
  overallSeverity: 'critical' | 'warning' | 'info';
  healthScore?: number;
  /** 联合诊断：双源融合后的联合置信度 */
  combinedConfidence?: 'high' | 'medium' | 'low';
  /** 联合诊断：融合过程中发现的冲突摘要 */
  fusionConflicts?: string[];
}
