import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Collapse, Segmented, Space, Table, Tag, Typography, Upload } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { UploadOutlined } from '@ant-design/icons';
import type { HarAnalysisResult, HarRequestEntry } from '../../harParser';
import type { AnalysisResult, URLRequest } from '../../parsers/netlog/parser';
import { parseBaselineHarFile } from '../../diagnosis/shared/baselineHarUpload';
import {
  buildBaselineCompareSummary,
  buildFinalDiagnosisSummary,
  compareCombinedBaselines,
  compareNetlogBaselines,
  parseBaselineNetlogFile,
  type DiagnosisSummary,
  type DiagnosticCard,
} from '../../diagnosis/shared';
import DiagnosisPanel from './DiagnosisPanel';
import ComparisonConditionsForm from './ComparisonConditions';
import { buildRelationshipCombinedSummary, withComparisonConditions, withComparisonSources, type ComparisonConditions } from '../../diagnosis/shared/comparisonConditions';
import { bindLocalFileIdentity } from '../../contexts/fileIdentity';

const { Text } = Typography;
export type CompareMode = 'har' | 'netlog' | 'combined';
export type CompareSource = 'har' | 'netlog';

export interface AcceptedComparison {
  mode: CompareMode;
  baselineHar: HarAnalysisResult | null;
  currentHar: HarAnalysisResult | null;
  baselineNetlog: AnalysisResult | null;
  currentNetlog: AnalysisResult | null;
  conditions: ComparisonConditions;
}

interface ComparisonPairAudit {
  source: CompareSource;
  baselineCount: number;
  currentCount: number;
  baselineDurationKnown: number;
  currentDurationKnown: number;
  commonRequestKeys?: number;
  baselineRequestKeys?: number;
  currentRequestKeys?: number;
  overlapRate?: number;
}

interface ComparisonAudit {
  complete: boolean;
  status: 'overlap' | 'partial' | 'unavailable' | 'incomplete';
  pairs: ComparisonPairAudit[];
}

interface BaselineCompareTabProps {
  currentNetlog?: AnalysisResult;
  accepted?: AcceptedComparison;
  onOpenRequest?: (side: 'baseline' | 'current', source: CompareSource, requestId: number) => void;
}

function cardsToSummary(cards: DiagnosticCard[], source: 'netlog' | 'combined'): DiagnosisSummary {
  return {
    cards,
    quality: { source, isDiagnosable: true, issues: [] },
    overallSeverity: cards.some(card => card.severity === 'critical')
      ? 'critical'
      : cards.some(card => card.severity === 'warning') ? 'warning' : 'info',
  };
}

function requestKey(url: string, method: string): string | undefined {
  try {
    const parsed = new URL(url);
    return `${method.toUpperCase()} ${parsed.origin.toLowerCase()}${parsed.pathname || '/'}`;
  } catch {
    return undefined;
  }
}

export function formatNetlogFactStatus(request: URLRequest): string {
  if (request.statusCode !== undefined && request.statusCode > 0) {
    return `HTTP ${request.statusCode}`;
  }
  if (request.error !== undefined && request.error !== 0) {
    return `${request.errorDesc || 'NetLog error'} (${request.error})`;
  }
  return request.status || '最终状态未知';
}

function countKnownDurations<T>(
  items: T[],
  getDuration: (item: T) => number | undefined,
): number {
  let count = 0;
  for (const item of items) {
    const duration = getDuration(item);
    if (duration !== undefined && Number.isFinite(duration)) count += 1;
  }
  return count;
}

function analyzeRequestKeyOverlap(
  baseline: Array<{ url: string; method: string }>,
  current: Array<{ url: string; method: string }>,
): {
  baselineKeys: number;
  currentKeys: number;
  commonKeys: number;
  overlapRate: number;
} {
  const baselineKeys = new Set<string>();
  const currentKeys = new Set<string>();
  for (const item of baseline) {
    const key = requestKey(item.url, item.method);
    if (key) baselineKeys.add(key);
  }
  let commonKeys = 0;
  for (const item of current) {
    const key = requestKey(item.url, item.method);
    if (!key || currentKeys.has(key)) continue;
    currentKeys.add(key);
    if (baselineKeys.has(key)) commonKeys += 1;
  }
  const unionSize = baselineKeys.size + currentKeys.size - commonKeys;
  return {
    baselineKeys: baselineKeys.size,
    currentKeys: currentKeys.size,
    commonKeys,
    overlapRate: unionSize > 0 ? commonKeys / unionSize : Number.NaN,
  };
}

export function buildComparisonAudit(input: {
  mode: CompareMode;
  baselineHar: HarAnalysisResult | null;
  currentHar: HarAnalysisResult | null;
  baselineNetlog: AnalysisResult | null;
  currentNetlog: AnalysisResult | null;
}): ComparisonAudit {
  const pairs: ComparisonPairAudit[] = [];

  if (input.mode === 'har' || input.mode === 'combined') {
    const baseline = input.baselineHar?.entries;
    const current = input.currentHar?.entries;
    const overlap = baseline && current
      ? analyzeRequestKeyOverlap(baseline, current)
      : undefined;
    pairs.push({
      source: 'har',
      baselineCount: baseline?.length || 0,
      currentCount: current?.length || 0,
      baselineDurationKnown: baseline
        ? countKnownDurations(baseline, entry => entry.time)
        : 0,
      currentDurationKnown: current
        ? countKnownDurations(current, entry => entry.time)
        : 0,
      commonRequestKeys: overlap?.commonKeys,
      baselineRequestKeys: overlap?.baselineKeys,
      currentRequestKeys: overlap?.currentKeys,
      overlapRate: overlap?.overlapRate,
    });
  }

  if (input.mode === 'netlog' || input.mode === 'combined') {
    const baseline = input.baselineNetlog?.urlRequests;
    const current = input.currentNetlog?.urlRequests;
    const overlap = baseline && current
      ? analyzeRequestKeyOverlap(baseline, current)
      : undefined;
    pairs.push({
      source: 'netlog',
      baselineCount: baseline?.length || 0,
      currentCount: current?.length || 0,
      baselineDurationKnown: baseline
        ? countKnownDurations(baseline, request => request.duration)
        : 0,
      currentDurationKnown: current
        ? countKnownDurations(current, request => request.duration)
        : 0,
      commonRequestKeys: overlap?.commonKeys,
      baselineRequestKeys: overlap?.baselineKeys,
      currentRequestKeys: overlap?.currentKeys,
      overlapRate: overlap?.overlapRate,
    });
  }

  const complete = pairs.every(pair => pair.commonRequestKeys !== undefined);
  const comparablePairs = pairs.filter(pair => (pair.commonRequestKeys || 0) > 0).length;
  const status = !complete
    ? 'incomplete'
    : comparablePairs === pairs.length
      ? 'overlap'
      : comparablePairs > 0
        ? 'partial'
        : 'unavailable';

  return { complete, status, pairs };
}

const harFactColumns: ColumnsType<HarRequestEntry> = [
  {
    title: '对象 ID',
    dataIndex: 'id',
    key: 'id',
    width: 100,
    render: (requestId: number) => `#${requestId}`,
  },
  {
    title: '请求键（不含 query）',
    key: 'requestKey',
    ellipsis: true,
    render: (_, entry) => requestKey(entry.url, entry.method) || '无法建立请求键',
  },
  {
    title: '状态',
    key: 'status',
    width: 170,
    render: (_, entry) => entry.status > 0
      ? `HTTP ${entry.status}`
      : entry.netErrorText || entry.failureText || '最终状态未知',
  },
  {
    title: '耗时',
    dataIndex: 'time',
    key: 'time',
    width: 100,
    render: (time: number) => Number.isFinite(time) ? `${Math.round(time)}ms` : '未知',
  },
];

const netlogFactColumns: ColumnsType<URLRequest> = [
  {
    title: '对象 ID',
    dataIndex: 'id',
    key: 'id',
    width: 100,
    render: (requestId: number) => `#${requestId}`,
  },
  {
    title: '请求键（不含 query）',
    key: 'requestKey',
    ellipsis: true,
    render: (_, request) => requestKey(request.url, request.method) || '无法建立请求键',
  },
  {
    title: '状态',
    key: 'status',
    width: 190,
    render: (_, request) => formatNetlogFactStatus(request),
  },
  {
    title: '耗时',
    dataIndex: 'duration',
    key: 'duration',
    width: 100,
    render: (duration?: number) => duration !== undefined && Number.isFinite(duration)
      ? `${Math.round(duration)}ms`
      : '未知',
  },
];

function requestColumns<T extends { id: number }>(
  columns: ColumnsType<T>, side: 'baseline' | 'current', source: CompareSource,
  onOpenRequest?: BaselineCompareTabProps['onOpenRequest'],
): ColumnsType<T> {
  if (!onOpenRequest) return columns;
  return [...columns, {
    title: '原证据', key: 'original-evidence', width: 130,
    render: (_, request) => <Button onClick={() => onOpenRequest(side, source, request.id)}>
      定位原请求 #{request.id}
    </Button>,
  }];
}

const BaselineCompareTab: React.FC<BaselineCompareTabProps> = ({ currentNetlog: initialCurrentNetlog, accepted, onOpenRequest }) => {
  const [mode, setMode] = useState<CompareMode>(accepted?.mode ?? (initialCurrentNetlog ? 'netlog' : 'har'));
  const [baselineHar, setBaselineHar] = useState<HarAnalysisResult | null>(accepted?.baselineHar ?? null);
  const [currentHar, setCurrentHar] = useState<HarAnalysisResult | null>(accepted?.currentHar ?? null);
  const [baselineNetlog, setBaselineNetlog] = useState<AnalysisResult | null>(accepted?.baselineNetlog ?? null);
  const [currentNetlog, setCurrentNetlog] = useState<AnalysisResult | null>(accepted?.currentNetlog ?? initialCurrentNetlog ?? null);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [conditions, setConditions] = useState<ComparisonConditions>(accepted?.conditions ?? {});
  const [started, setStarted] = useState(Boolean(accepted));
  const generations = useRef<Record<string, number>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!accepted && initialCurrentNetlog) {
      setCurrentNetlog(initialCurrentNetlog);
      setStarted(false);
    }
  }, [initialCurrentNetlog, accepted]);

  const setError = (key: string, error?: unknown) => {
    setErrors(current => ({
      ...current,
      [key]: error ? (error instanceof Error ? error.message : String(error)) : undefined,
    }));
  };

  const uploadHar = (key: string, setter: (value: HarAnalysisResult | null) => void) => (file: File) => {
    const generation = (generations.current[key] ?? 0) + 1;
    generations.current[key] = generation;
    setStarted(false);
    setter(null);
    setNames(current => ({ ...current, [key]: file.name }));
    setError(key);
    void parseBaselineHarFile(file)
      .then(value => {
        if (!mounted.current || generations.current[key] !== generation) return;
        bindLocalFileIdentity(value, file);
        setter(value);
      })
      .catch(error => {
        if (!mounted.current || generations.current[key] !== generation) return;
        setter(null);
        setError(key, error);
      });
    return false;
  };

  const uploadNetlog = (key: string, setter: (value: AnalysisResult | null) => void) => (file: File) => {
    const generation = (generations.current[key] ?? 0) + 1;
    generations.current[key] = generation;
    setStarted(false);
    setter(null);
    setNames(current => ({ ...current, [key]: file.name }));
    setError(key);
    void parseBaselineNetlogFile(file)
      .then(value => {
        if (!mounted.current || generations.current[key] !== generation) return;
        bindLocalFileIdentity(value, file);
        setter(value);
      })
      .catch(error => {
        if (!mounted.current || generations.current[key] !== generation) return;
        setter(null);
        setError(key, error);
      });
    return false;
  };

  const comparisonSummary = useMemo(() => {
    if (!started) return undefined;
    if (mode === 'har') {
      return baselineHar && currentHar ? withComparisonConditions(buildBaselineCompareSummary(baselineHar, currentHar), conditions) : undefined;
    }
    if (mode === 'netlog') {
      return baselineNetlog && currentNetlog
        ? withComparisonConditions(cardsToSummary(compareNetlogBaselines(baselineNetlog, currentNetlog), 'netlog'), conditions)
        : undefined;
    }
    if (!baselineHar || !currentHar || !baselineNetlog || !currentNetlog) return undefined;
    const baselineDiagnosis = buildRelationshipCombinedSummary(baselineHar, baselineNetlog, conditions);
    const currentDiagnosis = buildRelationshipCombinedSummary(currentHar, currentNetlog, conditions);
    const cards = compareCombinedBaselines(
      { har: baselineHar, netlog: baselineNetlog, finalSummary: buildFinalDiagnosisSummary(baselineDiagnosis, 'combined') },
      { har: currentHar, netlog: currentNetlog, finalSummary: buildFinalDiagnosisSummary(currentDiagnosis, 'combined') }
    );
    const pairLimits = [...baselineDiagnosis.cards, ...currentDiagnosis.cards]
      .flatMap(card => card.confidenceFactors || [])
      .filter(factor => factor.label === '可比性限制')
      .map(factor => factor.detail);
    return withComparisonConditions(cardsToSummary(cards, 'combined'), conditions, Array.from(new Set(pairLimits)));
  }, [started, conditions, mode, baselineHar, currentHar, baselineNetlog, currentNetlog]);
  const summary = useMemo(() => {
    if (!comparisonSummary) return undefined;
    const sources: Array<{ label: string; result: object }> = [];
    if (mode !== 'netlog') {
      if (baselineHar) sources.push({ label: '正常侧 HAR 文件身份', result: baselineHar });
      if (currentHar) sources.push({ label: '异常侧 HAR 文件身份', result: currentHar });
    }
    if (mode !== 'har') {
      if (baselineNetlog) sources.push({ label: '正常侧 NetLog 文件身份', result: baselineNetlog });
      if (currentNetlog) sources.push({ label: '异常侧 NetLog 文件身份', result: currentNetlog });
    }
    return withComparisonSources(comparisonSummary, sources);
  }, [comparisonSummary, mode, baselineHar, currentHar, baselineNetlog, currentNetlog]);
  const audit = useMemo(() => buildComparisonAudit({
    mode,
    baselineHar,
    currentHar,
    baselineNetlog,
    currentNetlog,
  }), [mode, baselineHar, currentHar, baselineNetlog, currentNetlog]);

  const uploadStatus = (key: string, text: string) => errors[key]
    ? <Text type="danger">{errors[key]}</Text>
    : <Text type="success">{text}</Text>;
  const auditStatus = audit.status === 'overlap'
    ? { type: 'info' as const, message: '两侧存在共同请求键，可查看差异但仍需确认采集条件' }
    : audit.status === 'partial'
      ? { type: 'warning' as const, message: '仅部分数据源存在共同请求' }
      : audit.status === 'unavailable'
        ? { type: 'warning' as const, message: '两侧没有共同请求键，不能直接归因' }
        : { type: 'info' as const, message: '补齐两侧样本后检查可比性' };
  const factCount = audit.pairs.reduce(
    (total, pair) => total + pair.baselineCount + pair.currentCount,
    0,
  );

  return (
    <div style={{ padding: 16 }}>
      <Alert
        type="info"
        showIcon
        message="正常/异常 A-B 对比"
        description="选择 HAR、NetLog 或联合模式，对比新增现象和退化线索。差异本身不是根因，所有结果都需要回到两侧证据确认。"
        style={{ marginBottom: 16 }}
      />

      {!accepted && <Segmented
        value={mode}
        onChange={value => { setMode(value as CompareMode); setStarted(false); }}
        options={[
          { label: 'HAR 对比', value: 'har' },
          { label: 'NetLog 对比', value: 'netlog' },
          { label: 'HAR + NetLog', value: 'combined' },
        ]}
        style={{ marginBottom: 16 }}
      />}

      {!accepted && <Space size={[12, 12]} wrap style={{ marginBottom: 16 }}>
        {(mode === 'har' || mode === 'combined') && (
          <>
            <Upload accept=".har,.json" showUploadList={false} beforeUpload={uploadHar('baselineHar', setBaselineHar)}>
              <Button icon={<UploadOutlined />}>正常 HAR</Button>
            </Upload>
            {baselineHar && uploadStatus('baselineHar', `${baselineHar.totalRequests} 请求`)}
            {!baselineHar && errors.baselineHar && uploadStatus('baselineHar', '')}
            <Upload accept=".har,.json" showUploadList={false} beforeUpload={uploadHar('currentHar', setCurrentHar)}>
              <Button icon={<UploadOutlined />}>异常 HAR</Button>
            </Upload>
            {currentHar && uploadStatus('currentHar', `${currentHar.totalRequests} 请求`)}
            {!currentHar && errors.currentHar && uploadStatus('currentHar', '')}
          </>
        )}

        {(mode === 'netlog' || mode === 'combined') && (
          <>
            <Upload accept=".json" showUploadList={false} beforeUpload={uploadNetlog('baselineNetlog', setBaselineNetlog)}>
              <Button icon={<UploadOutlined />}>正常 NetLog</Button>
            </Upload>
            {baselineNetlog && uploadStatus('baselineNetlog', `${baselineNetlog.totalEvents} events`)}
            {!baselineNetlog && errors.baselineNetlog && uploadStatus('baselineNetlog', '')}
            <Upload accept=".json" showUploadList={false} beforeUpload={uploadNetlog('currentNetlog', setCurrentNetlog)}>
              <Button icon={<UploadOutlined />}>异常 NetLog</Button>
            </Upload>
            {currentNetlog && uploadStatus('currentNetlog', `${currentNetlog.totalEvents} events${initialCurrentNetlog === currentNetlog ? '（当前文件）' : ''}`)}
            {!currentNetlog && errors.currentNetlog && uploadStatus('currentNetlog', '')}
          </>
        )}
      </Space>}
      {!accepted && <>
        <p>{Object.entries(names).map(([key, name]) => `${key}: ${name}`).join('；')}</p>
        <ComparisonConditionsForm value={conditions} onChange={value => { setConditions(value); setStarted(false); }} />
        <Button type="primary" disabled={!audit.complete} onClick={() => setStarted(true)}>发起 A/B 对比</Button>
      </>}

      <Alert
        type={auditStatus.type}
        showIcon
        message={auditStatus.message}
        description="这里只比较 method + origin + pathname；query 值不参与匹配，重叠率按共同键占两侧键并集计算。账号、操作步骤、缓存、网络环境和采集窗口是否一致仍需人工确认。"
        style={{ marginTop: accepted ? 0 : 16, marginBottom: 12 }}
      />

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {audit.pairs.map(pair => (
          <Tag key={pair.source}>
            {pair.source === 'har' ? 'HAR' : 'NetLog'}：
            正常 {pair.baselineCount} / 异常 {pair.currentCount}；
            共同请求键 {pair.commonRequestKeys === undefined ? '待补齐' : pair.commonRequestKeys}；
            键集合 {pair.baselineRequestKeys === undefined ? '-' : pair.baselineRequestKeys}
            /{pair.currentRequestKeys === undefined ? '-' : pair.currentRequestKeys}；
            重叠 {pair.overlapRate === undefined || !Number.isFinite(pair.overlapRate)
              ? '未知'
              : `${Math.round(pair.overlapRate * 100)}%`}；
            耗时覆盖 {pair.baselineDurationKnown}/{pair.baselineCount} → {pair.currentDurationKnown}/{pair.currentCount}
          </Tag>
        ))}
      </div>

      {summary ? (
        <DiagnosisPanel summary={summary} showEvidenceNavigation={false} />
      ) : (
        <Alert
          type="warning"
          message={audit.complete ? '样本已就绪，请明确发起 A/B 对比' : mode === 'combined' ? '请补齐正常/异常两侧 HAR 与 NetLog' : '请同时提供正常样本和异常样本'}
          style={{ marginTop: 16 }}
        />
      )}

      <Collapse
        style={{ marginTop: 16 }}
        items={[{
          key: 'comparison-facts',
          label: `双侧请求事实（${factCount} 项）`,
          children: (
            <div style={{ display: 'grid', gap: 16 }}>
              {(mode === 'har' || mode === 'combined') && (
                <>
                  <section aria-labelledby="baseline-har-facts">
                    <h3 id="baseline-har-facts">正常侧 HAR</h3>
                    <Table
                      size="small"
                      rowKey="id"
                      dataSource={baselineHar?.entries || []}
                      columns={requestColumns(harFactColumns, 'baseline', 'har', onOpenRequest)}
                      pagination={{ pageSize: 10, showSizeChanger: false }}
                      scroll={{ x: 720 }}
                      locale={{ emptyText: '正常侧 HAR 槽位尚无请求' }}
                    />
                  </section>
                  <section aria-labelledby="current-har-facts">
                    <h3 id="current-har-facts">异常侧 HAR</h3>
                    <Table
                      size="small"
                      rowKey="id"
                      dataSource={currentHar?.entries || []}
                      columns={requestColumns(harFactColumns, 'current', 'har', onOpenRequest)}
                      pagination={{ pageSize: 10, showSizeChanger: false }}
                      scroll={{ x: 720 }}
                      locale={{ emptyText: '异常侧 HAR 槽位尚无请求' }}
                    />
                  </section>
                </>
              )}
              {(mode === 'netlog' || mode === 'combined') && (
                <>
                  <section aria-labelledby="baseline-netlog-facts">
                    <h3 id="baseline-netlog-facts">正常侧 NetLog</h3>
                    <Table
                      size="small"
                      rowKey="id"
                      dataSource={baselineNetlog?.urlRequests || []}
                      columns={requestColumns(netlogFactColumns, 'baseline', 'netlog', onOpenRequest)}
                      pagination={{ pageSize: 10, showSizeChanger: false }}
                      scroll={{ x: 740 }}
                      locale={{ emptyText: '正常侧 NetLog 槽位尚无请求' }}
                    />
                  </section>
                  <section aria-labelledby="current-netlog-facts">
                    <h3 id="current-netlog-facts">异常侧 NetLog</h3>
                    <Table
                      size="small"
                      rowKey="id"
                      dataSource={currentNetlog?.urlRequests || []}
                      columns={requestColumns(netlogFactColumns, 'current', 'netlog', onOpenRequest)}
                      pagination={{ pageSize: 10, showSizeChanger: false }}
                      scroll={{ x: 740 }}
                      locale={{ emptyText: '异常侧 NetLog 槽位尚无请求' }}
                    />
                  </section>
                </>
              )}
            </div>
          ),
        }]}
      />
    </div>
  );
};

export default BaselineCompareTab;
