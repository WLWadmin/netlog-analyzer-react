import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Card, Collapse, Table, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { HarAnalysisResult } from '../../harParser';
import type { AnalysisResult, FailedDomain, ParsedEvent } from '../../parsers/netlog/parser';
import {
  buildCombinedDiagnosisSummary,
  buildFinalDiagnosisSummary,
  buildHarObservations,
  buildNetlogObservations,
  calculateCombinedDiagnosisCoverage,
  correlateHarRequestsToNetlog,
} from '../../diagnosis/shared';
import { buildTimeAlignmentContext } from '../../diagnosis/shared/timeAlignment';
import { extractDnsIpEvidenceFromNetlog, type IpRoutingConclusion } from '../../diagnosis/ipEvidence';
import type { DnsIpEvidenceSummary } from '../../diagnosis/ipEvidence';
import type { NetlogDatasetState } from '../../workers/netlogDatasetTypes';
import { getNetlogEndpointEvidenceInWorker } from '../../workers/workerClient';
import DnsAndIpEvidencePanel from '../shared/DnsAndIpEvidencePanel';
import DiagnosisPanel from '../shared/DiagnosisPanel';
import FinalDiagnosisPanel from '../shared/FinalDiagnosisPanel';
import NetlogProxyEvidencePanel from './NetlogProxyEvidencePanel';
import UploadZone from './UploadZone';
import { useNavigation } from '../../contexts/NavigationContext';
import { buildNetlogEventNavigationHint } from '../../diagnosis/shared/evidenceNavigation';
import type { UploadFileTypeHint } from '../../upload/parseUploadedInput';
import CombinedCorrelationPanel from '../shared/CombinedCorrelationPanel';
import { buildRelationshipCombinedSummary, hasComparableConditions, type ComparisonConditions } from '../../diagnosis/shared/comparisonConditions';

interface EvidenceChainTabProps {
  result: AnalysisResult;
  events: ParsedEvent[];
  harResult: HarAnalysisResult | null;
  onUploadMissingFile?: (
    data: unknown,
    isTextLog?: boolean,
    repairInfo?: HarAnalysisResult['repairInfo'],
    fileTypeHint?: UploadFileTypeHint
  ) => void;
  onLookupConclusionsChange?: (conclusions: IpRoutingConclusion[]) => void;
  dataset?: NetlogDatasetState;
  combinedEnabled?: boolean;
}

const FailedDomainEvidencePanel: React.FC<{ result: AnalysisResult }> = ({ result }) => {
  const rows = (result.failedDomains || []).slice(0, 20);
  const columns: ColumnsType<FailedDomain> = [
    { title: '域名', dataIndex: 'domain', key: 'domain', ellipsis: true },
    { title: '错误码', dataIndex: 'errorCodes', key: 'errorCodes', render: (codes?: number[]) => codes?.join(', ') || '-' },
    { title: '失败次数', dataIndex: 'count', key: 'count', width: 100 },
    { title: '解析 IP', dataIndex: 'ips', key: 'ips', ellipsis: true, render: (ips?: string[]) => ips?.slice(0, 5).join(', ') || '-' },
  ];

  return (
    <Card title="失败域名与错误码" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}>
      <Table
        size="small"
        rowKey="domain"
        dataSource={rows}
        columns={columns}
        pagination={{ pageSize: 8, showSizeChanger: false }}
        locale={{ emptyText: '未识别到失败域名' }}
      />
    </Card>
  );
};

export const CombinedEvidenceEntry: React.FC<{
  harResult: HarAnalysisResult | null;
  netlogResult: AnalysisResult;
  onUploadMissingFile?: EvidenceChainTabProps['onUploadMissingFile'];
  conditions?: ComparisonConditions;
}> = ({ harResult, netlogResult, onUploadMissingFile, conditions }) => {
  const { navigateTo } = useNavigation();
  const summary = useMemo(() => {
    if (!harResult) return undefined;
    return conditions ? buildRelationshipCombinedSummary(harResult, netlogResult, conditions)
      : buildCombinedDiagnosisSummary(harResult, netlogResult);
  }, [harResult, netlogResult, conditions]);
  const finalSummary = useMemo(
    () => summary ? buildFinalDiagnosisSummary(summary, 'combined') : undefined,
    [summary]
  );
  const correlationAudit = useMemo(() => {
    if (!harResult) return undefined;
    const harObservations = buildHarObservations(harResult.entries);
    const datasetComplete = !netlogResult.largeFileMode?.truncatedEventsPreview && netlogResult.largeFileMode?.reachedEventsEnd !== false;
    const netlogObservations = buildNetlogObservations(netlogResult, { datasetComplete });
    const timeContext = buildTimeAlignmentContext(harResult.entries, netlogResult.urlRequests, netlogResult.netlogClockContext);
    const correlations = correlateHarRequestsToNetlog(harResult.entries, netlogResult.urlRequests, timeContext);
    return {
      correlations,
      timeContext,
      coverage: calculateCombinedDiagnosisCoverage(
        harObservations,
        netlogObservations,
        correlations,
        !datasetComplete,
        { timeContext, comparable: hasComparableConditions(conditions) },
      ),
    };
  }, [harResult, netlogResult, conditions]);

  if (!harResult) {
    return (
      <Card title="HAR + NetLog 联合诊断入口" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}>
        <Alert
          type="info"
          showIcon
          message="可补充同次 HAR 增强诊断"
          description="HAR 能说明页面请求现象，NetLog 能解释浏览器网络栈证据。两者结合可提高定位质量。"
          style={{ marginBottom: 12 }}
        />
        {onUploadMissingFile && <UploadZone onFileLoaded={onUploadMissingFile} compact />}
      </Card>
    );
  }

  return (
    <Card title="HAR + NetLog 联合诊断入口" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}>
      {finalSummary && (
        <FinalDiagnosisPanel
          finalSummary={finalSummary}
          defaultOS={netlogResult.capturedOS}
          coverage={correlationAudit?.coverage}
          hideReferenceConclusions
          onOpenHarRequests={requestIds => navigateTo({
            tab: 'requests',
            fileType: 'har',
            evidenceSource: 'har',
            source: 'combined-diagnosis',
            filters: { requestId: requestIds.length === 1 ? requestIds[0] : undefined, requestIds },
            highlight: { requestIds },
          })}
          onOpenNetlogEvidence={(sourceIds, eventIds) => {
            const eventTarget = buildNetlogEventNavigationHint(eventIds[0]);
            navigateTo({
              tab: 'events',
              fileType: 'netlog',
              evidenceSource: 'netlog',
              source: 'combined-diagnosis',
              filters: {
                sourceId: sourceIds.length === 1 ? String(sourceIds[0]) : eventTarget.sourceId,
                eventType: eventTarget.eventType,
              },
              highlight: { sourceIds },
              scrollTo: eventTarget.scrollTo,
            });
          }}
          onOpenUnexplained={(requestIds, sourceIds) => {
            if (requestIds.length > 0) navigateTo({ tab: 'requests', fileType: 'har', filters: { requestIds }, highlight: { requestIds } });
            else navigateTo({ tab: 'events', fileType: 'netlog', filters: { sourceId: sourceIds.length === 1 ? String(sourceIds[0]) : undefined }, highlight: { sourceIds } });
          }}
        />
      )}
      {correlationAudit && (
        <CombinedCorrelationPanel
          correlations={correlationAudit.correlations}
          timeContext={correlationAudit.timeContext}
          onOpenHarRequest={requestId => navigateTo({
            tab: 'requests',
            fileType: 'har',
            evidenceSource: 'har',
            source: 'combined-correlation-audit',
            filters: { requestId },
            highlight: { requestIds: [requestId] },
          })}
          onOpenNetlogRequest={requestId => navigateTo({
            tab: 'requests',
            fileType: 'netlog',
            evidenceSource: 'netlog',
            source: 'combined-correlation-audit',
            filters: { requestId },
            highlight: { requestIds: [requestId] },
          })}
        />
      )}
      {summary && (
        <Collapse style={{ marginTop: 12 }}>
          <Collapse.Panel header={`完整联合诊断报告（共 ${summary.cards.length} 项）`} key="combined-report">
            <DiagnosisPanel summary={summary} />
          </Collapse.Panel>
        </Collapse>
      )}
    </Card>
  );
};

const EvidenceChainTab: React.FC<EvidenceChainTabProps> = ({
  result,
  harResult,
  onUploadMissingFile,
  onLookupConclusionsChange,
  dataset,
  combinedEnabled = true,
}) => {
  const fallbackDnsIpEvidence = useMemo(() => extractDnsIpEvidenceFromNetlog(result), [result]);
  const [datasetDnsIpEvidence, setDatasetDnsIpEvidence] = useState<DnsIpEvidenceSummary | undefined>();

  useEffect(() => {
    let cancelled = false;
    setDatasetDnsIpEvidence(undefined);
    if (dataset?.status !== 'ready' || !dataset.analysisId) return () => { cancelled = true; };
    getNetlogEndpointEvidenceInWorker({ analysisId: dataset.analysisId })
      .then(summary => {
        if (!cancelled) setDatasetDnsIpEvidence(summary);
      })
      .catch(err => {
        if (!cancelled) message.warning('Dataset endpoint evidence 读取失败，已回退到摘要证据：' + (err as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [dataset?.status, dataset?.analysisId]);

  const dnsIpEvidence = datasetDnsIpEvidence || fallbackDnsIpEvidence;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <NetlogProxyEvidencePanel result={result} />
      {datasetDnsIpEvidence && (
        <Alert
          type="success"
          showIcon
          message="当前 DNS/IP 证据来自 Dataset 全量 reducer"
          description="该视图不再受 eventsPreview=20000 或 URL_REQUEST.events 截断限制；无法关联具体请求的 socket peer 会标记为候选线索。"
        />
      )}
      <DnsAndIpEvidencePanel
        summary={dnsIpEvidence}
        onLookupConclusionsChange={onLookupConclusionsChange}
        analysisId={dataset?.status === 'ready' ? dataset.analysisId : undefined}
        evidenceSource={datasetDnsIpEvidence ? 'dataset' : 'summary'}
      />
      <FailedDomainEvidencePanel result={result} />
      {combinedEnabled ? <CombinedEvidenceEntry
        harResult={harResult}
        netlogResult={result}
        onUploadMissingFile={onUploadMissingFile}
      /> : <Alert type="info" message="快捷 Combined 已解除"
        description="双方原始证据与独立报告仍保留，可从顶部重新建立关系。" />}
    </div>
  );
};

export default EvidenceChainTab;
