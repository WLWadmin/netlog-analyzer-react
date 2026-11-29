import React, { useMemo, useRef } from 'react';
import { Alert, Button, Card, Space, Tag, Typography } from 'antd';
import { ApiOutlined, RadarChartOutlined } from '@ant-design/icons';
import type { HarAnalysisResult } from '../../harParser';
import type { AnalysisResult, ParsedEvent } from '../../parsers/netlog/parser';
import { useNetlogDiagnosisSummary } from '../../hooks/useNetlogDiagnosisSummary';
import FinalDiagnosisPanel from '../shared/FinalDiagnosisPanel';
import DiagnosisPanel from '../shared/DiagnosisPanel';
import UploadZone from './UploadZone';
import NetlogMetricExplainPanel from './NetlogMetricExplainPanel';
import { buildNetlogObservations, calculateNetlogDiagnosisCoverage } from '../../diagnosis/shared';
import { useNavigation } from '../../contexts/NavigationContext';
import { useFileViewPosition } from '../../contexts/useFileViewState';
import { buildNetlogEventNavigationHint } from '../../diagnosis/shared/evidenceNavigation';
import type { UploadFileTypeHint } from '../../upload/parseUploadedInput';
import { hasFullQualityCoverage } from '../../parsers/shared/qualityCoverage';
import type { NetlogDatasetState } from '../../workers/netlogDatasetTypes';
import './netlogNavigation.css';

interface ConclusionActionTabProps {
  result: AnalysisResult;
  events: ParsedEvent[];
  dataset?: NetlogDatasetState;
  harResult: HarAnalysisResult | null;
  onUploadMissingFile?: (
    data: unknown,
    isTextLog?: boolean,
    repairInfo?: HarAnalysisResult['repairInfo'],
    fileTypeHint?: UploadFileTypeHint
  ) => void;
  onNavigate: (tab: string, subTab?: string) => void;
}

const ConclusionActionTab: React.FC<ConclusionActionTabProps> = ({
  result,
  events,
  dataset,
  harResult,
  onUploadMissingFile,
  onNavigate,
}) => {
  const viewRef = useRef<HTMLDivElement>(null);
  useFileViewPosition(result, 'netlog-diagnosis', viewRef);
  const { loading, finalSummary } = useNetlogDiagnosisSummary(result, events);
  const { navigateTo } = useNavigation();
  const datasetComplete = !result.largeFileMode?.truncatedEventsPreview && result.largeFileMode?.reachedEventsEnd !== false;
  const observations = useMemo(() => buildNetlogObservations(result, { datasetComplete }), [result, datasetComplete]);
  const coverage = useMemo(
    () => {
      const explanation = calculateNetlogDiagnosisCoverage(result, observations, { datasetComplete });
      return { ...explanation, denominatorMayBeIncomplete: explanation.denominatorMayBeIncomplete
        || !hasFullQualityCoverage(result.qualityReport?.assessment?.facts) };
    },
    [result, observations, datasetComplete]
  );
  const statusTone = finalSummary?.status === 'has-conclusion'
    ? { bg: 'var(--surface-success-soft)', color: 'var(--color-success)', label: '已有可执行结论' }
    : finalSummary?.status === 'limited-conclusion'
      ? { bg: 'var(--surface-warning-soft)', color: 'var(--color-warning)', label: '结论有限' }
      : { bg: 'var(--bg-hover)', color: 'var(--text-secondary)', label: '证据不足' };
  return (
    <div ref={viewRef} className="netlog-conclusion">
      <header className="netlog-conclusion__header">
        <div>
          <Typography.Title level={2}>结论与行动</Typography.Title>
          <Space size={8} wrap>
            <Tag>{dataset?.status === 'ready' ? `全量索引就绪 · ${(dataset.eventCount ?? result.totalEvents).toLocaleString()} 事件`
              : dataset?.status === 'importing' ? '全量索引中'
              : dataset?.status === 'error' ? '索引失败 · 当前保留解析范围' : 'Dataset 未就绪 · 当前为已解析记录或摘要'}</Tag>
            <Tag>{coverage.denominatorMayBeIncomplete ? '覆盖范围有限' : '已解析范围'} · {result.urlRequests.length} 请求</Tag>
            <Tag style={{ background: statusTone.bg, color: statusTone.color }}>{loading ? '正在生成结论' : statusTone.label}</Tag>
          </Space>
        </div>
        <Button onClick={() => onNavigate('expert', 'data-loaded')}>采集范围 / Data Loaded</Button>
      </header>
      <div className="netlog-conclusion__summary">
        <span>URL 请求 <strong>{result.urlRequests.length}</strong></span>
        <span>错误记录 <strong>{result.errors.length}</strong></span>
        <span>代理 / VPN <strong>{result.proxyInfo.hasProxy || result.proxyInfo.isVPN ? '有配置或线索' : '未发现配置线索'}</strong></span>
        <span>异常解释 {coverage.totalAbnormalObjects > 0 ? `${Math.round(coverage.coverageRate * 100)}%（${coverage.totalAbnormalObjects} 个已确认对象）` : '无可用分母'}</span>
      </div>

      {loading ? (
        <DiagnosisPanel loading />
      ) : (
        <FinalDiagnosisPanel
          finalSummary={finalSummary}
          coverage={coverage}
          hideReferenceConclusions
          showTopProblems
          netlogWorkbench
          defaultOS={result.capturedOS}
          netlogRequests={result.urlRequests}
          title="本次诊断结果"
          modeLabelOverride="NetLog 网络栈诊断"
          evidenceButton={{ text: '查看关键证据', onClick: () => onNavigate('evidence') }}
          expertButtonText="查看完整专家报告"
          onShowExpertDetails={() => onNavigate('expert', 'report')}
          onOpenHarRequests={requestIds => navigateTo({
            tab: 'requests',
            fileType: 'netlog',
            source: 'netlog-final-diagnosis',
            filters: { requestId: requestIds.length === 1 ? requestIds[0] : undefined },
            highlight: { requestIds },
            returnTo: {
              label: '返回诊断结论',
              tab: 'conclusion',
              fileType: 'netlog',
            },
          })}
          onOpenNetlogEvidence={(sourceIds, eventIds) => {
            const eventTarget = buildNetlogEventNavigationHint(eventIds[0]);
            navigateTo({
              tab: 'events',
              fileType: 'netlog',
              evidenceSource: 'netlog',
              source: 'netlog-final-diagnosis',
              filters: {
                sourceId: sourceIds.length === 1 ? String(sourceIds[0]) : eventTarget.sourceId,
                eventType: eventTarget.eventType,
              },
              highlight: { sourceIds },
              scrollTo: eventTarget.scrollTo,
              returnTo: {
                label: '返回诊断结论',
                tab: 'conclusion',
                fileType: 'netlog',
              },
            });
          }}
          onOpenUnexplained={(requestIds, sourceIds) => {
            if (requestIds.length > 0) navigateTo({ tab: 'requests', fileType: 'netlog', highlight: { requestIds } });
            else if (sourceIds.length > 0) navigateTo({ tab: 'events', fileType: 'netlog', filters: { sourceId: sourceIds.length === 1 ? String(sourceIds[0]) : undefined }, highlight: { sourceIds } });
            else onNavigate('evidence');
          }}
        />
      )}

      <nav className="netlog-conclusion__tools" aria-label="进一步复核">
        <Button onClick={() => onNavigate('requests')}>定位失败 / 慢请求</Button>
        <Button onClick={() => onNavigate('evidence')}>查看关键证据</Button>
        <Button onClick={() => onNavigate('expert', 'events')}>事件列表</Button>
        <Button onClick={() => onNavigate('expert', 'source-chain')}>源链路</Button>
        <Button onClick={() => onNavigate('expert', 'timeline')}>Timeline</Button>
        <Button onClick={() => onNavigate('expert', 'report')}>完整专家报告</Button>
      </nav>
      <NetlogMetricExplainPanel result={result} />

      <Card
        className="netlog-combined-status-card"
        title={<span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ApiOutlined /> HAR + NetLog 联合诊断状态</span>}
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border-color)',
          borderRadius: 'var(--radius-card)',
        }}
        styles={{ body: { padding: 18 } }}
      >
        {harResult ? (
          <Alert
            type="success"
            showIcon
            message="已加载同次 HAR，可查看联合诊断证据"
            description="HAR 能说明页面请求现象，NetLog 能解释浏览器网络栈证据。两者结合可提高定位质量。"
            action={<Button size="small" icon={<RadarChartOutlined />} onClick={() => onNavigate('evidence')}>查看联合证据</Button>}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Alert
              type="info"
              showIcon
              message="可补充同次 HAR 增强诊断"
              description="当前已加载 NetLog。追加上传同一次问题复现导出的 HAR 文件后，可把 HAR 请求现象和 NetLog 网络栈证据放在一起验证。"
            />
            {onUploadMissingFile && (
              <>
                <Typography.Text type="secondary">如果手头有同次 HAR，可在这里追加上传。</Typography.Text>
                <UploadZone onFileLoaded={onUploadMissingFile} compact />
              </>
            )}
          </div>
        )}
      </Card>
    </div>
  );
};

export default ConclusionActionTab;
