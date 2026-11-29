import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ApartmentOutlined,
  DashboardOutlined,
  FileSearchOutlined,
  GlobalOutlined,
  InteractionOutlined,
  MedicineBoxOutlined,
  NodeIndexOutlined,
} from '@ant-design/icons';
import type { TraceAnalysisResult } from '../../diagnosis/trace';
import { buildTraceJsonExport, buildTraceMarkdownReport, serializeTraceJsonExport } from '../../parsers/trace/exportTraceReport';
import { useNavigation } from '../../contexts/NavigationContext';
import { useFileViewPosition } from '../../contexts/useFileViewState';
import { bindFileIdentity, getFileIdentity } from '../../contexts/fileIdentity';
import type { TraceTab } from '../../utils/hashRouting';
import { useExportPreview } from '../shared/useExportPreview';
import type { TraceWorkbenchClient } from '../../workbench/client';
import { isTraceWorkbenchEnabled } from '../../workbench/featureFlag';
import { AnalysisDisclaimer } from '../shared/AnalysisDisclaimer';
import { buildTraceDiagnosisViewModel, type TraceEvidenceTarget, type TraceFactTarget } from './traceDiagnosisViewModel';
import TraceConclusionTab from './tabs/TraceConclusionTab';
import TraceEvidenceTab from './tabs/TraceEvidenceTab';
import TraceInteractionsTab from './tabs/TraceInteractionsTab';
import TraceMainThreadTab from './tabs/TraceMainThreadTab';
import TraceNetworkTab from './tabs/TraceNetworkTab';
import TraceOverviewTab from './tabs/TraceOverviewTab';
import TraceRenderingTab from './tabs/TraceRenderingTab';
import TraceWorkbenchInternalPanel from './TraceWorkbenchInternalPanel';
import ResultWorkbenchShell, { type ResultWorkbenchNavItem } from '../shared/ResultWorkbenchShell';
import FileReliabilitySummary from '../shared/FileReliabilitySummary';
import './traceResultPage.css';

interface TraceResultPageProps {
  result: TraceAnalysisResult;
  activeTab?: TraceTab;
  onTabChange?: (tab: TraceTab) => void;
  workbenchClient?: TraceWorkbenchClient;
}

const TABS: Array<ResultWorkbenchNavItem & { key: TraceTab }> = [
  { key: 'conclusion', label: '结论', icon: <MedicineBoxOutlined />, group: '诊断' },
  { key: 'overview', label: '概览', icon: <DashboardOutlined />, group: '诊断' },
  { key: 'network', label: '网络', icon: <GlobalOutlined />, group: '事实' },
  { key: 'main-thread', label: '主线程', icon: <ApartmentOutlined />, group: '事实' },
  { key: 'rendering', label: '渲染', icon: <NodeIndexOutlined />, group: '事实' },
  { key: 'interactions', label: '交互', icon: <InteractionOutlined />, group: '事实' },
  { key: 'evidence', label: '全部证据', icon: <FileSearchOutlined />, group: '深度核验' },
];

const TraceResultPage: React.FC<TraceResultPageProps> = ({
  result,
  activeTab = 'conclusion',
  onTabChange,
  workbenchClient,
}) => {
  const { navigateTo, navigateBack, historyDepth } = useNavigation();
  const [visitedTabs, setVisitedTabs] = useState<TraceTab[]>([activeTab]);
  const activePageRef = useRef<HTMLDivElement>(null);
  useFileViewPosition(result, `trace-${activeTab}`, activePageRef);
  useEffect(() => {
    setVisitedTabs(previous => previous.includes(activeTab) ? previous : [...previous, activeTab]);
  }, [activeTab]);
  const [exportError, setExportError] = useState('');
  const { openExportPreview, exportPreview } = useExportPreview(result);
  const diagnosisViewModel = useMemo(() => buildTraceDiagnosisViewModel(result), [result]);
  // Public evidence controls share the report revision used by WP03 navigation.
  bindFileIdentity(result.context, getFileIdentity(result));

  const exportMarkdown = () => {
    setExportError('');
    try {
      const report = buildTraceMarkdownReport(result);
      openExportPreview({
        filename: `chromium-trace-analysis-${Date.now()}.md`,
        mime: 'text/markdown;charset=utf-8',
        text: report,
        formatLabel: 'Markdown',
        scopeLabel: '当前 Trace 分析结果：诊断与性能报告',
      });
    } catch {
      setExportError('Markdown 导出失败，请重试。');
    }
  };

  const exportJson = () => {
    setExportError('');
    try {
      const payload = buildTraceJsonExport(result);
      openExportPreview({
        filename: `chromium-trace-analysis-${Date.now()}.json`,
        mime: 'application/json;charset=utf-8',
        text: serializeTraceJsonExport(payload),
        formatLabel: 'JSON',
        scopeLabel: '当前 Trace 分析结果：结构化诊断数据',
      });
    } catch {
      setExportError('JSON 导出失败，请重试。');
    }
  };

  const navigateFact = (target: TraceFactTarget) => {
    navigateTo({ fileType: 'trace', tab: target.tab, scrollTo: { type: 'fact', id: target.factId } });
    onTabChange?.(target.tab);
  };

  const navigateEvidence = (target: TraceEvidenceTarget) => {
    navigateTo({ fileType: 'trace', evidenceSource: 'trace', tab: 'evidence', scrollTo: { type: 'evidence', id: target.evidenceId } });
    onTabChange?.('evidence');
  };

  const qualityLabel = result.context.quality.level === 'good'
    ? '良好'
    : result.context.quality.level === 'partial'
      ? '部分可用'
      : '证据不足';

  return (
    <ResultWorkbenchShell
      parser="trace"
      parserLabel="Trace"
      statusLabel={`证据质量：${qualityLabel}`}
      activeKey={activeTab}
      items={TABS}
      onChange={key => onTabChange?.(key as TraceTab)}
      reliabilitySummary={<FileReliabilitySummary facts={{
        originalRecords: { state: 'exact', value: result.intake.eventCount + result.context.quality.skippedEventCount },
        reliableRecords: result.intake.eventCount, quarantinedRecords: 0,
        excludedRecords: { state: 'exact', value: result.context.quality.skippedEventCount },
        scanComplete: true, diagnosticFieldsInvalid: false,
      }} />}
    >
      <section className="trace-result" aria-labelledby="trace-result-title">
        <header className="trace-result-heading">
          <div>
            <div className="trace-result-identity">
              <span>CHROMIUM PERFORMANCE TRACE</span>
              <strong>Trace 分析</strong>
            </div>
            <h1 id="trace-result-title">性能诊断</h1>
            <p>从页面加载、网络、主线程、渲染和交互事实中定位优先排查方向。</p>
          </div>
          <div className="trace-result-heading-actions">
            <div className="trace-export-actions">
              <button type="button" onClick={exportMarkdown}>导出 Markdown</button>
              <button type="button" onClick={exportJson}>导出 JSON</button>
            </div>
            <div className={`trace-quality-level is-${result.context.quality.level}`}>
              <span>证据质量</span>
              <strong>{qualityLabel}</strong>
            </div>
          </div>
        </header>

        {exportPreview}
        {exportError && <div className="trace-export-error" role="alert">{exportError}</div>}

        {activeTab === 'conclusion' && (
          <AnalysisDisclaimer
            title="Trace 分析边界"
            description="当前结论只基于本次录制窗口内的有限事实。缺失采集上下文、未校准时间域或弱关联线索不会被写成确定根因。"
          />
        )}

        {/* Keep visited public views mounted so expert disclosures and pagination
            survive evidence visits. This does not create another Worker session. */}
        <div ref={activeTab === 'conclusion' ? activePageRef : undefined} hidden={activeTab !== 'conclusion'}>
        {(activeTab === 'conclusion' || visitedTabs.includes('conclusion')) && (
          <TraceConclusionTab
            observationOnlyMessage={diagnosisViewModel.observationOnlyMessage}
            primary={diagnosisViewModel.primary}
            secondary={diagnosisViewModel.secondary}
            onNavigateEvidence={navigateEvidence}
            onNavigateFact={navigateFact}
          />
        )}
        </div>
        <div ref={activeTab === 'overview' ? activePageRef : undefined} hidden={activeTab !== 'overview'}>
          {(activeTab === 'overview' || visitedTabs.includes('overview')) && <TraceOverviewTab result={result} />}
        </div>
        <div ref={activeTab === 'network' ? activePageRef : undefined} hidden={activeTab !== 'network'}>
          {(activeTab === 'network' || visitedTabs.includes('network')) && <TraceNetworkTab context={result.context} />}
        </div>
        <div ref={activeTab === 'main-thread' ? activePageRef : undefined} hidden={activeTab !== 'main-thread'}>
          {(activeTab === 'main-thread' || visitedTabs.includes('main-thread')) && <TraceMainThreadTab context={result.context} />}
        </div>
        <div ref={activeTab === 'rendering' ? activePageRef : undefined} hidden={activeTab !== 'rendering'}>
          {(activeTab === 'rendering' || visitedTabs.includes('rendering')) && <TraceRenderingTab context={result.context} />}
        </div>
        <div ref={activeTab === 'interactions' ? activePageRef : undefined} hidden={activeTab !== 'interactions'}>
          {(activeTab === 'interactions' || visitedTabs.includes('interactions')) && <TraceInteractionsTab context={result.context} />}
        </div>
        <div ref={activeTab === 'evidence' ? activePageRef : undefined} hidden={activeTab !== 'evidence'}>
        {(activeTab === 'evidence' || visitedTabs.includes('evidence')) && (
          <TraceEvidenceTab
            context={result.context}
            onReturnToConclusion={() => historyDepth ? navigateBack() : onTabChange?.('conclusion')}
          />
        )}
        </div>

        {isTraceWorkbenchEnabled() && (
          <TraceWorkbenchInternalPanel
            client={workbenchClient}
            diagnoses={result.diagnosis.diagnoses}
            findings={result.diagnosis.findings}
          />
        )}
      </section>
    </ResultWorkbenchShell>
  );
};

export default TraceResultPage;
