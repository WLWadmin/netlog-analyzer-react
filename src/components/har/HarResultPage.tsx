import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert, Modal } from 'antd';
import { UnorderedListOutlined, MedicineBoxOutlined, FileSearchOutlined } from '@ant-design/icons';
import { HarAnalysisResult } from '../../harParser';
import HarSummaryCards from './HarSummaryCards';
import HarRequestTable, { StatusFilter } from './HarRequestTable';
import HarNoviceDiagnosisOverview from './HarNoviceDiagnosisOverview';
import HarRecoveryPanel from './HarRecoveryPanel';
import { AnalysisDisclaimer } from '../shared/AnalysisDisclaimer';
import RawEvidenceExplorer from '../raw/RawEvidenceExplorer';
import ResultWorkbenchShell, { type ResultWorkbenchNavItem } from '../shared/ResultWorkbenchShell';
import './harResultPage.css';
import { useNavigation } from '../../contexts/NavigationContext';
import { useFileViewState } from '../../contexts/useFileViewState';
import { getHarTimingCompleteness, HAR_TIMING_LIMITATION } from '../../diagnosis/shared/harTimingCompleteness';
import FileQualityPanel from '../shared/FileQualityPanel';
import FileReliabilitySummary from '../shared/FileReliabilitySummary';
import { getFileIdentity, sameFileIdentity } from '../../contexts/fileIdentity';

interface HarResultPageProps {
  result: HarAnalysisResult;
  fileSize?: number;
  rawData?: unknown;
  rawDataId?: string;
  /** 外层控制的 activeTab，由 App hash 路由驱动 */
  activeTab?: string;
  /** tab 切换回调，用于同步 hash */
  onTabChange?: (tab: string) => void;
  appendContent?: ReactNode;
}

// HAR 解析结果整体页面：请求详情优先，现象摘要仅描述请求层表现。
const HarResultPage: React.FC<HarResultPageProps> = ({ result, fileSize, rawData, rawDataId, activeTab: externalActiveTab, onTabChange, appendContent }) => {
  const [internalActiveKey, setInternalActiveKey] = useState('summary');
  const [qualityOpen, setQualityOpen] = useFileViewState(result, 'har-page', 'quality-open', false);
  const validTabs = ['requests', 'summary', 'raw-evidence'];
  const activeKey = externalActiveTab && validTabs.includes(externalActiveTab) ? externalActiveTab : internalActiveKey;
  const [statusFilter, setStatusFilter] = useFileViewState<StatusFilter>(result, 'har-page', 'status', 'all');
  const [categoryFilter, setCategoryFilter] = useFileViewState(result, 'har-page', 'category', 'all');
  const { navigateTo, intent } = useNavigation();
  useEffect(() => {
    if (!intent || intent.fileType !== 'har' || intent.tab !== 'requests') return;
    if (intent.targetFile && !sameFileIdentity(intent.targetFile, getFileIdentity(result))) return;
    // Follow only accepted navigation, preserving the existing standalone page
    // callback without letting a stale evidence handler switch the current tab.
    setInternalActiveKey('requests');
    onTabChange?.('requests');
  }, [intent, result, onTabChange]);
  const incompleteTimingIds = useMemo(() => result.qualityReport ? [] : result.entries.filter(entry => !getHarTimingCompleteness(entry).complete).map(entry => entry.id), [result.entries, result.qualityReport]);

  const jumpToRequests = (filter: StatusFilter) => {
    setStatusFilter(filter);
    setCategoryFilter('all'); // 卡片点击时重置类型筛选为 All
    const nextKey = 'requests';
    setInternalActiveKey(nextKey);
    onTabChange?.(nextKey);
  };

  const handleTabChange = (key: string) => {
    setInternalActiveKey(key);
    onTabChange?.(key);
  };

  const tabItems = [
    {
      key: 'requests',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <UnorderedListOutlined />
          请求详情
        </span>
      ),
      children: (
        <HarRequestTable
          result={result}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          categoryFilter={categoryFilter}
          onCategoryFilterChange={setCategoryFilter}
          bodySource={{ rawData, rawDataId }}
        />
      ),
    },
    {
      key: 'summary',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <MedicineBoxOutlined />
          网络问题定位
        </span>
      ),
      children: <HarNoviceDiagnosisOverview result={result} />,
    },
    {
      key: 'raw-evidence',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <FileSearchOutlined />
          原始证据
        </span>
      ),
      children: (rawData || rawDataId) ? (
        <RawEvidenceExplorer
          rawData={rawData}
          rawDataId={rawDataId}
          fileName="HAR 原始证据"
          sourceType="har"
        />
      ) : null,
    },
  ];
  const activeContent = tabItems.find(item => item.key === activeKey)?.children ?? tabItems[1].children;
  const navItems: ResultWorkbenchNavItem[] = [
    { key: 'summary', label: '网络问题定位', icon: <MedicineBoxOutlined />, group: '诊断' },
    { key: 'requests', label: '请求详情', icon: <UnorderedListOutlined />, group: '诊断', count: result.totalRequests },
    { key: 'raw-evidence', label: '原始证据', icon: <FileSearchOutlined />, group: '深度核验' },
  ];
  const fileQualityPanel = <FileQualityPanel report={result.qualityReport} onLocate={location => {
    if (location.requestId === undefined) return;
    setQualityOpen(false);
    navigateTo({
      tab: 'requests',
      fileType: 'har',
      targetFile: getFileIdentity(result),
      filters: { requestId: location.requestId, requestIds: [location.requestId] },
      highlight: { requestIds: [location.requestId] },
    });
  }} />;

  return (
    <ResultWorkbenchShell
      parser="har"
      parserLabel="HAR"
      statusLabel={`${result.totalRequests.toLocaleString()} 个请求`}
      activeKey={activeKey}
      items={navItems}
      onChange={handleTabChange}
      reliabilitySummary={<FileReliabilitySummary report={result.qualityReport}
        onOpen={result.qualityReport ? () => setQualityOpen(true) : undefined} />}
    >
      <div className="har-result-page">
        {activeKey === 'summary' && <AnalysisDisclaimer variant="har" title="HAR 解析说明" />}
        {result.repairInfo?.repaired ? <HarRecoveryPanel info={result.repairInfo} /> : null}
        {incompleteTimingIds.length > 0 && (
          <Alert type="warning" showIcon message={`${incompleteTimingIds.length} 条请求的必需 Timing 字段不完整`}
            description={<>{HAR_TIMING_LIMITATION} <button type="button" onClick={() => {
              navigateTo({ tab: 'requests', fileType: 'har', targetFile: getFileIdentity(result), filters: { requestIds: incompleteTimingIds }, highlight: { requestIds: incompleteTimingIds } });
            }}>定位受影响请求</button></>} />
        )}
        {result.bodyRetention.mode === 'optimized' && result.bodyRetention.omittedCount > 0 && (
          <Alert
            type="info"
            showIcon
            message="已启用大 HAR 内存优化"
            description={`${result.bodyRetention.reason || '部分大型响应体已省略。'} 共省略 ${result.bodyRetention.omittedCount} 个大型响应体，约 ${Math.round(result.bodyRetention.omittedBytes / 1024 / 1024 * 10) / 10}MB；请求、响应头、timing、状态码和诊断字段仍会完整参与分析。`}
          />
        )}
        <section className="har-session-summary" aria-label="请求概览" data-summary-filter={activeKey === 'requests' ? statusFilter : undefined}>
          <div className="har-session-summary__heading">
            <strong>请求概览</strong>
          </div>
          <HarSummaryCards
            result={result}
            compact
            fileSize={fileSize}
            onFilterFailed={() => jumpToRequests('failed')}
            onFilterSlow={() => jumpToRequests('slow')}
            onFilterAll={() => jumpToRequests('all')}
          />
        </section>
        <div className="har-result-content" data-view={activeKey}>
          {activeContent}
        </div>
        {appendContent}
      </div>
      {result.qualityReport && (
        <Modal
          title="HAR 文件质量报告"
          open={qualityOpen}
          onCancel={() => setQualityOpen(false)}
          footer={null}
          destroyOnHidden
          width={760}
          styles={{ body: { maxHeight: '65vh', overflowY: 'auto' } }}
        >
          {fileQualityPanel}
        </Modal>
      )}
    </ResultWorkbenchShell>
  );
};

export default HarResultPage;
