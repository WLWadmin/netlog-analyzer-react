import React, { useMemo } from 'react';
import { Alert, Button, Collapse, Space, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { RequestCorrelation } from '../../diagnosis/shared/requestCorrelation';
import type { TimeAlignmentContext } from '../../diagnosis/shared/timeAlignment';

interface CombinedCorrelationPanelProps {
  correlations: RequestCorrelation[];
  timeContext: TimeAlignmentContext;
  onOpenHarRequest: (requestId: number) => void;
  onOpenNetlogRequest: (requestId: number) => void;
}

export function correlationPresentation(
  correlation: RequestCorrelation,
  timeContext: TimeAlignmentContext,
): {
  label: string;
  color: string;
  bucket: 'high' | 'supporting' | 'unmatched';
} {
  if (correlation.score <= 0) {
    return { label: '未匹配', color: 'default', bucket: 'unmatched' };
  }
  const timeConflict = timeContext.enabled
    && timeContext.windowMs !== undefined
    && correlation.timeDeltaMs !== undefined
    && correlation.timeDeltaMs > timeContext.windowMs;
  if (timeConflict) {
    return { label: '匹配但时间超窗', color: 'orange', bucket: 'supporting' };
  }
  if (correlation.score >= 0.9) {
    return { label: '高路径匹配', color: 'green', bucket: 'high' };
  }
  return { label: '支持线索', color: 'orange', bucket: 'supporting' };
}

const CombinedCorrelationPanel: React.FC<CombinedCorrelationPanelProps> = ({
  correlations,
  timeContext,
  onOpenHarRequest,
  onOpenNetlogRequest,
}) => {
  const summary = useMemo(() => correlations.reduce(
    (result, correlation) => {
      const bucket = correlationPresentation(correlation, timeContext).bucket;
      result[bucket] += 1;
      return result;
    },
    { high: 0, supporting: 0, unmatched: 0 },
  ), [correlations, timeContext]);
  const columns = useMemo<ColumnsType<RequestCorrelation>>(() => [
    {
      title: 'HAR 请求',
      dataIndex: 'harRequestId',
      key: 'harRequestId',
      width: 100,
      render: (requestId: number) => `#${requestId}`,
    },
    {
      title: '匹配键（不含 query）',
      dataIndex: 'safeKey',
      key: 'safeKey',
      ellipsis: true,
    },
    {
      title: '关联',
      key: 'level',
      width: 100,
      render: (_, correlation) => {
        const status = correlationPresentation(correlation, timeContext);
        return <Tag color={status.color}>{status.label}</Tag>;
      },
    },
    {
      title: '匹配依据与限制',
      key: 'basis',
      render: (_, correlation) => (
        <div style={{ display: 'grid', gap: 4 }}>
          <span>{correlation.reasons.join('；') || '没有可用匹配依据'}</span>
          {correlation.conflicts.length > 0 && (
            <span style={{ color: 'var(--color-warning, #9a6700)' }}>
              限制：{correlation.conflicts.join('；')}
            </span>
          )}
          {timeContext.enabled
            && timeContext.windowMs !== undefined
            && correlation.timeDeltaMs !== undefined && (
              <span style={{
                color: correlation.timeDeltaMs > timeContext.windowMs
                  ? 'var(--color-warning, #9a6700)'
                  : 'var(--text-secondary)',
              }}>
                时间差 {Math.round(correlation.timeDeltaMs)}ms / 窗口 {timeContext.windowMs}ms
              </span>
          )}
        </div>
      ),
    },
    {
      title: '双侧回查',
      key: 'actions',
      width: 210,
      render: (_, correlation) => (
        <Space size={4} wrap>
          <Button
            size="small"
            onClick={() => onOpenHarRequest(correlation.harRequestId)}
            aria-label={`查看 HAR 请求 ${correlation.harRequestId}`}
          >
            HAR #{correlation.harRequestId}
          </Button>
          <Button
            size="small"
            disabled={correlation.primaryNetlogSourceId === undefined}
            onClick={() => {
              if (correlation.primaryNetlogSourceId !== undefined) {
                onOpenNetlogRequest(correlation.primaryNetlogSourceId);
              }
            }}
            aria-label={correlation.primaryNetlogSourceId === undefined
              ? `HAR 请求 ${correlation.harRequestId} 没有可回查的 NetLog 请求`
              : `查看 NetLog 请求 ${correlation.primaryNetlogSourceId}`}
          >
            {correlation.primaryNetlogSourceId === undefined
              ? '无 NetLog 对象'
              : `NetLog #${correlation.primaryNetlogSourceId}`}
          </Button>
        </Space>
      ),
    },
  ], [onOpenHarRequest, onOpenNetlogRequest, timeContext]);

  return (
    <Collapse
      style={{ marginTop: 12 }}
      items={[{
        key: 'correlation-audit',
        label: `关联审计（高路径匹配 ${summary.high} / 支持线索 ${summary.supporting} / 未匹配 ${summary.unmatched}）`,
        children: (
          <div style={{ display: 'grid', gap: 12 }}>
            <Alert
              type={timeContext.enabled ? 'success' : 'warning'}
              showIcon
              message={timeContext.enabled ? '已启用时间窗口校准' : '未启用时间窗口校准'}
              description={timeContext.reason}
            />
            <Alert
              type="info"
              showIcon
              message="关联只用于组织双侧证据"
              description="高路径匹配、支持线索和时间重叠都不等同于因果关系；冲突与未匹配对象会保留，不会被融合成确定根因。"
            />
            <Table
              size="small"
              rowKey="harRequestId"
              dataSource={correlations}
              columns={columns}
              pagination={{ pageSize: 8, showSizeChanger: false }}
              scroll={{ x: 920 }}
              locale={{ emptyText: '当前文件没有可关联的 HAR 请求' }}
            />
          </div>
        ),
      }]}
    />
  );
};

export default CombinedCorrelationPanel;
