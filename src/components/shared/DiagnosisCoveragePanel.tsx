import React from 'react';
import { Card, Progress, Tag } from 'antd';
import { CheckCircleOutlined, FieldTimeOutlined, QuestionCircleOutlined } from '@ant-design/icons';
import type { DiagnosisCoverage } from '../../diagnosis/shared';

interface DiagnosisCoveragePanelProps {
  coverage?: DiagnosisCoverage;
  onOpenUnexplained?: (requestIds: number[], sourceIds: number[]) => void;
}

const metricStyle: React.CSSProperties = {
  border: '1px solid rgba(148,163,184,0.22)',
  borderRadius: 14,
  padding: 12,
  background: 'var(--bg-surface)',
};

const DiagnosisCoveragePanel: React.FC<DiagnosisCoveragePanelProps> = ({ coverage: data, onOpenUnexplained }) => {
  if (!data) return null;
  const hasCoverage = data.totalAbnormalObjects > 0 && Number.isFinite(data.coverageRate);
  const percent = hasCoverage ? Math.round(data.coverageRate * 100) : 0;
  const canOpenUnexplained = data.unexplainedRequestIds.length > 0 || data.unexplainedSourceIds.length > 0;

  return (
    <Card
      size="small"
      title={<span style={{ fontWeight: 600 }}>已确认异常对象的解释覆盖率</span>}
      style={{ borderRadius: 12, borderColor: 'var(--border-color)', background: 'var(--bg-elevated)' }}
      styles={{ body: { padding: 14 } }}
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 0.8fr) minmax(0, 1.2fr)', gap: 14, alignItems: 'center' }}>
        <Progress
          type="circle"
          percent={percent}
          size={92}
          strokeColor={data.denominatorMayBeIncomplete ? 'var(--text-secondary)' : 'var(--color-primary)'}
          format={() => hasCoverage ? `${percent}%` : '无法计算'}
        />
        <div style={{ display: 'grid', gap: 8 }}>
          <div style={metricStyle}>
            <CheckCircleOutlined style={{ color: '#16a34a', marginRight: 6 }} />
            已解释：<strong>{data.explained}</strong>
          </div>
          <div style={metricStyle}>
            <FieldTimeOutlined style={{ color: '#f59e0b', marginRight: 6 }} />
            部分解释：<strong>{data.partiallyExplained}</strong>
          </div>
          <button
            type="button"
            disabled={!canOpenUnexplained || !onOpenUnexplained}
            onClick={() => onOpenUnexplained?.(data.unexplainedRequestIds, data.unexplainedSourceIds)}
            style={{
              ...metricStyle,
              textAlign: 'left',
              cursor: canOpenUnexplained && onOpenUnexplained ? 'pointer' : 'default',
              color: 'inherit',
            }}
          >
            <QuestionCircleOutlined style={{ color: '#64748b', marginRight: 6 }} />
            未解释：<strong>{data.unexplained}</strong>
          </button>
        </div>
      </div>
      <p style={{ color: 'var(--text-secondary)', fontSize: 12, lineHeight: 1.7 }}>
        分母为已确认的 {data.totalAbnormalObjects} 个异常对象；已解释 {data.explained} 个。
        比例包含已解释与部分解释的对象。
        {data.denominatorMayBeIncomplete
          ? ' 原始文件分母或扫描范围有限，此比例仅描述已确认子集，不代表全文件覆盖。'
          : ' 此比例描述异常对象解释程度，不是原始记录解析率，也不代表网络正常。'}
      </p>
      <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {data.denominatorMayBeIncomplete && <Tag color="orange">分母可能不完整</Tag>}
        {data.reasons.slice(0, 2).map(item => <Tag key={item.reason}>{item.reason}</Tag>)}
        {data.totalAbnormalObjects === 0 && <Tag>无可用异常对象，无法计算解释覆盖率</Tag>}
      </div>
    </Card>
  );
};

export default DiagnosisCoveragePanel;
