import React, { useEffect, useRef, useState } from 'react';
import { Tag, Button } from 'antd';
import {
  DashboardOutlined,
  FileTextOutlined,
  BranchesOutlined,
} from '@ant-design/icons';
import type { LogAnalysisResult } from '../../logParser';
import { TOP_PREVIEW_COUNT } from '../../constants/analysisThresholds';
import LogInsightBanner from './LogInsightBanner';
import LogSummaryCards from './LogSummaryCards';
import LogStatsCharts from './LogStatsCharts';
import LogFlowGroups from './LogFlowGroups';
import LogRawList from './LogRawList';
import LogPerformanceTab from './LogPerformanceTab';
import LogParseCoveragePanel from './LogParseCoveragePanel';
import { AnalysisDisclaimer } from '../shared/AnalysisDisclaimer';
import ResultWorkbenchShell, { type ResultWorkbenchNavItem } from '../shared/ResultWorkbenchShell';
import FileReliabilitySummary from '../shared/FileReliabilitySummary';
import { useNavigation } from '../../contexts/NavigationContext';
import { useFileViewPosition, useFileViewState } from '../../contexts/useFileViewState';
import { bindFileIdentity, getFileIdentity, sameFileIdentity } from '../../contexts/fileIdentity';
import './logResultPage.css';

interface LogResultPageProps {
  result: LogAnalysisResult;
  /** 外层控制的 activeTab，由 App hash 路由驱动 */
  activeTab?: string;
  /** tab 切换回调，用于同步 hash */
  onTabChange?: (tab: string) => void;
}

const LogResultPage: React.FC<LogResultPageProps> = ({ result, activeTab: externalActiveTab, onTabChange }) => {
  const [internalActiveTab, setInternalActiveTab] = useState('overview');
  const validTabs = ['overview', 'flows', 'performance', 'raw'];
  const activeTab = externalActiveTab && validTabs.includes(externalActiveTab) ? externalActiveTab : internalActiveTab;
  const [filterErrorOnly, setFilterErrorOnly] = useFileViewState(result, 'log-page', 'errorOnly', false);
  const [visitedTabs, setVisitedTabs] = useState<string[]>([activeTab]);
  const activePageRef = useRef<HTMLDivElement>(null);
  // Position and disclosures share the same WP03 destination snapshot.
  useFileViewPosition(result, `log-${activeTab}`, activePageRef);
  const { navigateTo, intent, consumeIntent } = useNavigation();
  const identity = getFileIdentity(result);
  bindFileIdentity(result.entries, identity);
  useEffect(() => {
    setVisitedTabs(previous => previous.includes(activeTab) ? previous : [...previous, activeTab]);
  }, [activeTab]);
  useEffect(() => {
    if (intent?.fileType === 'log' && intent.tab === activeTab
      && (!intent.targetFile || sameFileIdentity(intent.targetFile, identity))
      && (intent.restoring || !intent.scrollTo)) consumeIntent(intent.id);
  }, [intent, activeTab, identity, consumeIntent]);

  const {
    insight,
    stats,
    groups,
    entries,
    parsedLines,
    totalNonEmptyLines,
  } = result;

  const handleTabChange = (key: string) => {
    setInternalActiveTab(key);
    onTabChange?.(key);
  };
  const openFlows = (groupId?: string) => {
    navigateTo({ fileType: 'log', targetFile: identity, tab: 'flows',
      scrollTo: groupId ? { type: 'group', id: groupId } : undefined });
    handleTabChange('flows');
  };
  const locateEntry = (entryId: string) => {
    navigateTo({ fileType: 'log', targetFile: identity, tab: 'raw', scrollTo: { type: 'log', id: entryId } });
    handleTabChange('raw');
  };

  const tabItems = [
    {
      key: 'overview',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <DashboardOutlined />
          日志概览
        </span>
      ),
      children: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <LogParseCoveragePanel result={result} />
          <LogInsightBanner insight={insight} />
          <LogSummaryCards
            stats={stats}
            onFilterError={() => {
              setFilterErrorOnly(true);
              openFlows();
            }}
          />
          <LogStatsCharts stats={stats} />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <Tag color="blue" style={{ fontSize: 11, marginBottom: 0 }}>Top {TOP_PREVIEW_COUNT} 预览</Tag>
              {groups.length > TOP_PREVIEW_COUNT && (
                <Button size="small" type="link" onClick={() => openFlows()} style={{ padding: 0 }}>
                  查看全部 {groups.length} 条
                </Button>
              )}
            </div>
            <LogFlowGroups groups={groups.slice(0, TOP_PREVIEW_COUNT)} allEntries={entries}
              view="log-overview-flows" onOpenGroup={openFlows} onLocateEntry={locateEntry} />
          </div>
        </div>
      ),
    },
    {
      key: 'flows',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <BranchesOutlined />
          操作流程 / 结构化日志
          {filterErrorOnly && (
            <span style={{ fontSize: 11, color: '#ff4d4f', marginLeft: 4 }}>(仅失败)</span>
          )}
        </span>
      ),
      children: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="log-filter-btn"
              data-active={filterErrorOnly}
              onClick={() => setFilterErrorOnly(!filterErrorOnly)}
            >
              {filterErrorOnly ? '显示全部' : '仅显示失败'}
            </button>
          </div>
          <LogFlowGroups groups={groups} allEntries={entries} filterErrorOnly={filterErrorOnly}
            active={activeTab === 'flows'} onOpenGroup={openFlows} onLocateEntry={locateEntry} />
        </div>
      ),
    },
    {
      key: 'performance',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <DashboardOutlined />
          日志统计
        </span>
      ),
      children: <LogPerformanceTab result={result} onOpenEntry={entryId => {
        const group = groups.find(item => item.entries.some(entry => entry.id === entryId));
        if (group) openFlows(group.id);
      }} />,
    },
    {
      key: 'raw',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <FileTextOutlined />
          原始日志
        </span>
      ),
      children: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <LogParseCoveragePanel result={result} />
          <LogRawList entries={entries} active={activeTab === 'raw'} />
        </div>
      ),
    },
  ];
  const navItems: ResultWorkbenchNavItem[] = [
    { key: 'overview', label: '日志概览', icon: <DashboardOutlined />, group: '分析' },
    { key: 'flows', label: '操作流程', icon: <BranchesOutlined />, group: '分析', count: groups.length },
    { key: 'performance', label: '日志统计', icon: <DashboardOutlined />, group: '分析' },
    { key: 'raw', label: '原始日志', icon: <FileTextOutlined />, group: '深度核验', count: totalNonEmptyLines },
  ];

  return (
    <ResultWorkbenchShell
      parser="log"
      parserLabel="Log"
      statusLabel={`${parsedLines.toLocaleString()} / ${totalNonEmptyLines.toLocaleString()} 行已识别`}
      activeKey={activeTab}
      items={navItems}
      onChange={handleTabChange}
      reliabilitySummary={<FileReliabilitySummary facts={{
        originalRecords: { state: 'exact', value: totalNonEmptyLines }, reliableRecords: parsedLines,
        quarantinedRecords: 0, excludedRecords: { state: 'exact', value: result.skippedLines },
        scanComplete: true, diagnosticFieldsInvalid: false,
      }} />}
    >
      <div className="log-result-page" key={`${identity.fileKey}:${identity.fileRevision}`}>
        {activeTab === 'overview' && <AnalysisDisclaimer variant="log" />}
        <div className="log-result-content">
          {/* Retain visited controls and incremental lists during evidence visits. */}
          {tabItems.map(item => (
            <div key={item.key} data-log-page={item.key} hidden={activeTab !== item.key}
              ref={activeTab === item.key ? activePageRef : undefined}>
              {(activeTab === item.key || visitedTabs.includes(item.key)) && item.children}
            </div>
          ))}
        </div>
      </div>
    </ResultWorkbenchShell>
  );
};

export default LogResultPage;
