import { DownOutlined } from '@ant-design/icons';
import type { FileQualityReport, QualityCount, QualityScanFacts } from '../../parsers/shared/fileQuality';
import { qualityIssueLabels } from './FileQualityPanel';
import './fileReliabilitySummary.css';

const count = (value?: QualityCount) => value?.state === 'exact' ? value.value.toLocaleString() : '未知';

export default function FileReliabilitySummary({ report, facts = report?.assessment?.facts, onOpen }: {
  report?: FileQualityReport;
  facts?: QualityScanFacts;
  onOpen?: () => void;
}) {
  const confirmed = facts?.confirmedUnparsedRecords
    ?? (facts?.excludedRecords.state === 'exact' ? facts.quarantinedRecords + facts.excludedRecords.value : undefined);
  const unparsed = confirmed === undefined ? '未知' : confirmed.toLocaleString();
  const parsed = facts ? facts.reliableRecords.toLocaleString() : '未知';
  const missing = facts?.missingFieldRecords;
  const highlights = [confirmed !== undefined && confirmed > 0 ? `确认未解析 ${unparsed}` : null,
    missing?.state === 'exact' && missing.value > 0 ? `已解析但缺字段 ${count(missing)}` : null].filter(Boolean);
  const samples = report?.issues.flatMap(issue => issue.samples.slice(0, 1).map(sample => ({ code: issue.code, path: sample.jsonPath }))).slice(0, 3) ?? [];
  return <section className="file-reliability" aria-label="当前文件可靠性摘要">
    <div className="file-reliability__controls">
      <details>
        <summary>
          <strong>文件可靠性</strong>
          <span>已解析 {parsed}{facts?.originalRecords.state === 'exact' ? ` / ${count(facts.originalRecords)}` : ''}</span>
          {highlights.length > 0 && <span className="file-reliability__warning">{highlights.join(' · ')}</span>}
          <DownOutlined aria-hidden="true" />
        </summary>
        <div className="file-reliability__metrics">
          <div className="file-reliability__counts">
            <span>原始总数 {count(facts?.originalRecords)}</span>
            <span title="确认未解析包含隔离与排除；不包含已解析但缺字段的记录">确认未解析 {unparsed}</span>
            <span>隔离 {facts ? facts.quarantinedRecords.toLocaleString() : '未知'}</span>
            <span>排除 {count(facts?.excludedRecords)}</span>
            <span>已解析但缺字段 {count(facts?.missingFieldRecords)}</span>
            {report && <span>发现 {report.issues.reduce((sum, issue) => sum + issue.count, 0).toLocaleString()} 处问题</span>}
          </div>
          {samples.length > 0 && <div className="file-reliability__samples"><strong>问题位置示例</strong>{samples.map(sample => <div key={`${sample.code}:${sample.path}`}>{qualityIssueLabels[sample.code]}：<code>{sample.path}</code></div>)}</div>}
          {report?.format === 'har' && facts?.timingIncompleteRecords?.state === 'exact' && facts.timingIncompleteRecords.value > 0 &&
            <p>{facts.timingIncompleteRecords.value.toLocaleString()} 条请求的 Timing 不完整或无效，耗时分析受限；缺失字段不能视为 0ms。</p>}
        </div>
      </details>
      {onOpen && <button type="button" onClick={onOpen}>文件质量报告</button>}
    </div>
  </section>;
}
