import React, { useRef } from 'react';
import { Button, Spin } from 'antd';
import type { DiagnosisSummary } from '../../diagnosis/shared/types';
import DiagnosticCard from './DiagnosticCard';
import CollectionQualityAlert from './CollectionQualityAlert';
import ExportSummaryButton from './ExportSummaryButton';
import EmptyState from './EmptyState';
import { useFileViewState, useFileViewPosition } from '../../contexts/useFileViewState';
import { useDiagnosisReadingOwner } from './DiagnosisReadingContext';
import WorkbenchDetail from './WorkbenchDetail';

interface DiagnosisPanelProps {
  summary?: DiagnosisSummary;
  loading?: boolean;
  showExport?: boolean;
  showEvidenceNavigation?: boolean;
  initialCardCount?: number;
  cardLoadStep?: number;
}

const DiagnosisPanel: React.FC<DiagnosisPanelProps> = ({
  summary,
  loading,
  showExport = true,
  showEvidenceNavigation = true,
  initialCardCount,
  cardLoadStep,
}) => {
  const fallbackOwner = useRef({});
  const owner = useDiagnosisReadingOwner(summary ?? fallbackOwner.current);
  const [visibleCardCount, setVisibleCardCount] = useFileViewState(owner, 'diagnosis-cards', 'count', initialCardCount ?? 3);
  const [query, setQuery] = useFileViewState(owner, 'diagnosis-cards', 'query', '');
  const [selectedId, setSelectedId] = useFileViewState<string | undefined>(owner, 'diagnosis-cards', 'selected', undefined);
  const readingRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement>(null);
  useFileViewPosition(owner, 'diagnosis-cards', readingRef);

  if (loading) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        style={{ padding: 40, textAlign: 'center' }}
      >
        <Spin size="large" aria-hidden="true" />
        <div style={{ marginTop: 12, color: 'var(--text-muted)' }}>正在分析诊断…</div>
      </div>
    );
  }

  if (!summary) {
    return (
      <div role="status" aria-live="polite">
        <EmptyState
          title="尚未生成诊断结果"
          description="完成文件分析后，此处会显示当前证据范围内的诊断结论。"
          style={{ marginTop: 40 }}
        />
      </div>
    );
  }

  if (summary.cards.length === 0) {
    return (
      <div role="status" aria-live="polite">
        <CollectionQualityAlert quality={summary.quality} />
        <EmptyState
          title="当前范围未检测到明显问题"
          description="这不代表网络绝对正常；仍需结合文件覆盖、缺失证据和实际复现情况判断。"
          style={{ marginTop: 40 }}
        />
      </div>
    );
  }

  const criticalCount = summary.cards.filter(c => c.severity === 'critical').length;
  const warningCount = summary.cards.filter(c => c.severity === 'warning').length;
  const infoCount = summary.cards.filter(c => c.severity === 'info').length;
  const confidenceText = summary.combinedConfidence === 'high' ? '高' : summary.combinedConfidence === 'medium' ? '中' : '低';
  const confidenceColor = summary.combinedConfidence === 'high' ? '#10b981' : summary.combinedConfidence === 'medium' ? '#f59e0b' : 'var(--text-secondary)';
  const matchingCards = query.trim() ? summary.cards.filter(card =>
    [card.title, card.conclusion, card.scope.summary, ...card.evidence.map(evidence => `${evidence.label} ${evidence.value}`)]
      .join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) : summary.cards;
  const nextVisibleCount = Math.min(visibleCardCount, matchingCards.length);
  const visibleCards = query.trim() ? matchingCards : matchingCards.slice(0, nextVisibleCount);
  const remainingCardCount = summary.cards.length - nextVisibleCount;
  const shouldBatchCards = !query.trim() && remainingCardCount > 0;
  const selectedCard = summary.cards.find(card => card.id === selectedId);

  return (
    <div ref={readingRef} style={{ padding: '16px 0' }}>
      {/* 采集质量提示 */}
      <CollectionQualityAlert quality={summary.quality} />

      {/* 诊断概览 + 导出按钮 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 20,
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {criticalCount > 0 && (
          <div
            style={{
              padding: '8px 16px',
              background: 'rgba(239, 68, 68, 0.08)',
              borderRadius: 8,
              border: '1px solid rgba(239, 68, 68, 0.2)',
            }}
          >
            <span style={{ color: '#ef4444', fontWeight: 700, fontSize: 18 }}>{criticalCount}</span>
            <span style={{ color: '#ef4444', fontSize: 13, marginLeft: 4 }}>严重</span>
          </div>
        )}
        {warningCount > 0 && (
          <div
            style={{
              padding: '8px 16px',
              background: 'rgba(245, 158, 11, 0.08)',
              borderRadius: 8,
              border: '1px solid rgba(245, 158, 11, 0.2)',
            }}
          >
            <span style={{ color: '#f59e0b', fontWeight: 700, fontSize: 18 }}>{warningCount}</span>
            <span style={{ color: '#f59e0b', fontSize: 13, marginLeft: 4 }}>警告</span>
          </div>
        )}
        {infoCount > 0 && (
          <div
            style={{
              padding: '8px 16px',
              background: 'rgba(59, 130, 246, 0.08)',
              borderRadius: 8,
              border: '1px solid rgba(59, 130, 246, 0.2)',
            }}
          >
            <span style={{ color: '#3b82f6', fontWeight: 700, fontSize: 18 }}>{infoCount}</span>
            <span style={{ color: '#3b82f6', fontSize: 13, marginLeft: 4 }}>提示</span>
          </div>
        )}
        {summary.healthScore !== undefined && (
          <div
            className="diagnosis-summary-chip diagnosis-summary-chip--health"
            style={{
              padding: '8px 16px',
              background: 'rgba(107, 114, 128, 0.06)',
              borderRadius: 8,
              border: '1px dashed rgba(107, 114, 128, 0.3)',
            }}
          >
            <span style={{ color: 'var(--text-secondary)', fontWeight: 700, fontSize: 18 }}>{summary.healthScore}</span>
            <span style={{ color: 'var(--text-secondary)', fontSize: 13, marginLeft: 4 }}>辅助健康分</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 11, marginLeft: 8 }}>（仅供参考，主诊断见上方卡片）</span>
          </div>
        )}
        {summary.combinedConfidence && (
          <div
            style={{
              padding: '8px 16px',
              background: `${confidenceColor}12`,
              borderRadius: 8,
              border: `1px solid ${confidenceColor}33`,
            }}
          >
            <span style={{ color: confidenceColor, fontWeight: 700, fontSize: 18 }}>{confidenceText}</span>
            <span style={{ color: confidenceColor, fontSize: 13, marginLeft: 4 }}>联合置信度</span>
          </div>
        )}
        </div>
        {showExport && summary.cards.length > 0 && (
          <ExportSummaryButton summary={summary} />
        )}
      </div>

      {/* 诊断卡片列表 */}
      <div className="diagnosis-reading-controls">
        <strong>{query.trim() ? `搜索结果 ${matchingCards.length} 项` : '优先阅读前三项'}</strong>
        <input aria-label="搜索全部诊断问题" value={query}
          onChange={event => setQuery(event.target.value)} placeholder="搜索问题或证据" />
        {query && <Button onClick={() => setQuery('')}>清除搜索</Button>}
      </div>
      <div>
        {visibleCards.map((card, index) => (
          <div key={card.id}>
          <DiagnosticCard
            card={card}
            index={index}
            showEvidenceNavigation={showEvidenceNavigation}
          />
          {showEvidenceNavigation && <Button aria-label={`在右侧复核：${card.title}`}
            ref={node => { if (node && card.id === selectedId) triggerRef.current = node; }}
            onClick={event => { triggerRef.current = event.currentTarget; setSelectedId(card.id); }}>在右侧复核</Button>}
          </div>
        ))}
        {query.trim() && matchingCards.length === 0 && <p role="status">全部诊断问题中没有匹配项；此结果不代表原始文件无问题。</p>}
        {shouldBatchCards && (
          <div style={{ textAlign: 'center', padding: '8px 0 16px' }}>
            <Button
              type="link"
              onClick={() => setVisibleCardCount(prev => Math.min(prev + (cardLoadStep ?? summary.cards.length), summary.cards.length))}
              style={{ color: '#0ea5e9', fontSize: 13 }}
            >
              {cardLoadStep ? '加载更多诊断卡片' : '展开全部问题'}（剩余 {remainingCardCount} 张）
            </Button>
          </div>
        )}
      </div>
      <WorkbenchDetail open={!!selectedCard} onClose={() => setSelectedId(undefined)} triggerRef={triggerRef}>
        {selectedCard && <DiagnosticCard card={selectedCard} showEvidenceNavigation={showEvidenceNavigation} />}
      </WorkbenchDetail>
    </div>
  );
};

export default DiagnosisPanel;
