import React from 'react';
import { Button, Tag } from 'antd';
import { ArrowRightOutlined, CopyOutlined } from '@ant-design/icons';
import { formatHarTime } from '../../harParser';
import { getHarEvidenceLevelLabel, getHarRoleLabel, type HarIssueCluster } from '../../diagnosis/shared/harIssueClusters';
import { buildHarClusterCopyText } from './buildHarClusterCopyText';
import { useExportPreview } from '../shared/useExportPreview';

interface HarIssueClusterListProps {
  clusters: HarIssueCluster[];
  onOpenCluster: (cluster: HarIssueCluster) => void;
  recommendedChecks?: ReadonlyMap<number, string>;
  onOpenRequest?: (id: number) => void;
}

const severityColor = {
  critical: '#ef4444',
  warning: '#f59e0b',
  info: '#38bdf8',
};

const HarIssueClusterList: React.FC<HarIssueClusterListProps> = ({ clusters, onOpenCluster, recommendedChecks, onOpenRequest }) => {
  const { openExportPreview, exportPreview } = useExportPreview(clusters);
  if (!clusters.length) {
    return (
      <div style={{ padding: 16, border: '1px solid var(--border-color)', borderRadius: 12, color: 'var(--text-muted)' }}>
        当前没有更多问题组。
      </div>
    );
  }

  return (
    <>
      {exportPreview}
      <style>{`
        .har-issue-cluster-row {
          display: grid;
          grid-template-columns: minmax(220px, 1.5fr) 110px 120px 130px auto;
        }
        @media (max-width: 900px) {
          .har-issue-cluster-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
          .har-issue-cluster-title, .har-issue-cluster-actions { grid-column: 1 / -1; }
          .har-issue-cluster-actions { justify-content: flex-start !important; }
        }
        @media (max-width: 520px) {
          .har-issue-cluster-row { grid-template-columns: minmax(0, 1fr); }
          .har-issue-cluster-title, .har-issue-cluster-actions { grid-column: auto; }
        }
      `}</style>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {clusters.map(cluster => (
          <div
            key={cluster.id}
            className={`har-issue-cluster-row${recommendedChecks ? ' har-issue-cluster-row--priority' : ''}`}
            style={{
              gap: 12,
              alignItems: 'center',
              padding: '12px 14px',
              borderRadius: 8,
              border: '1px solid var(--border-color)',
              background: 'var(--bg-surface)',
            }}
          >
          <div className="har-issue-cluster-title" style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: severityColor[cluster.severity], flexShrink: 0 }} />
              <strong style={{ color: 'var(--text-primary)', fontSize: 13 }}>{cluster.title}</strong>
            </div>
            <div style={{ color: 'var(--text-muted)', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {cluster.groupingReason}
            </div>
          </div>
          <Tag>{getHarEvidenceLevelLabel(cluster.evidenceLevel)}</Tag>
          <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
            {cluster.affectedRequestCount} 请求 / {cluster.affectedDomainCount} 域名
          </span>
          <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
            {cluster.maxDurationMs ? formatHarTime(cluster.maxDurationMs) : '-'} · {cluster.roleHints.map(getHarRoleLabel).join('/')}
          </span>
          <div className="har-issue-cluster-actions" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            <Button size="small" icon={<CopyOutlined />} onClick={() => openExportPreview({
              filename: 'har-issue-summary.txt',
              mime: 'text/plain;charset=utf-8',
              text: buildHarClusterCopyText(cluster),
              formatLabel: 'TXT',
              scopeLabel: `当前 HAR 问题组：${cluster.title}`,
            })}>复制摘要</Button>
            <Button size="small" type="primary" icon={<ArrowRightOutlined />} onClick={() => onOpenCluster(cluster)}>查看请求</Button>
          </div>
          {recommendedChecks && (
            <div className="har-issue-cluster-check">
              <p>{cluster.userFacingSummary}</p>
              <div className="har-issue-cluster-evidence">
                <strong>证据：</strong>
                {cluster.representativeRequestIds.map(id => (
                  <Button key={id} size="small" onClick={() => onOpenRequest?.(id)}>Request #{id + 1}</Button>
                ))}
                <span>{cluster.evidence.find(item => item.label === '归组依据')?.value}</span>
              </div>
              <p><strong>推荐检查：</strong>{recommendedChecks.get(cluster.representativeRequestIds[0]) || cluster.userFacingSummary}</p>
            </div>
          )}
          </div>
        ))}
      </div>
    </>
  );
};

export default HarIssueClusterList;
