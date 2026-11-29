import React, { useId, useMemo, useRef } from 'react';
import { Button, Tag } from 'antd';
import type { FinalConclusionKind, FinalDiagnosisSummary } from '../../diagnosis/shared';
import { getNetlogPriorityFindings, groupNetlogFindings, type NetlogPriorityFinding } from '../../diagnosis/shared/netlogPriorityFindings';
import { sanitizeDiagnosisText } from '../../diagnosis/shared/maskedExport';
import NetlogFocusedAction from './NetlogFocusedAction';
import { useFileViewState } from '../../contexts/useFileViewState';
import { useDiagnosisReadingOwner } from '../shared/DiagnosisReadingContext';
import DiagnosticCard from '../shared/DiagnosticCard';
import WorkbenchDetail from '../shared/WorkbenchDetail';
import type { URLRequest } from '../../parsers/netlog/parser';

interface Props {
  summary: FinalDiagnosisSummary;
  priorities?: NetlogPriorityFinding[];
  onOpenRequests?: (ids: number[]) => void;
  onOpenEvidence?: (sources: number[], events: string[]) => void;
  requests?: URLRequest[];
  onCopyHandoff?: (text: string) => void;
  onRecordTextChange?: (conclusionId: string, record: string) => void;
}

const conclusionStatus: Record<FinalConclusionKind, string> = {
  confirmed: '已确认事实',
  'highly-likely': '高度疑似',
  'symptom-only': '已确认现象 · 原因待验证',
  'needs-more-data': '证据不足',
};

const emptyRequests: URLRequest[] = [];

const NetlogProblemOverview: React.FC<Props> = ({
  summary, priorities: suppliedPriorities, onOpenRequests, onOpenEvidence, requests = emptyRequests, onCopyHandoff, onRecordTextChange,
}) => {
  const owner = useDiagnosisReadingOwner(summary);
  const [query, setQuery] = useFileViewState(owner, 'netlog-problems', 'query', '');
  const [limit, setLimit] = useFileViewState(owner, 'netlog-problems', 'all-limit', 10);
  const [browseOpen, setBrowseOpen] = useFileViewState(owner, 'netlog-problems', 'all-open', false);
  const [selectedId, setSelectedId] = useFileViewState<string | undefined>(owner, 'netlog-problems', 'priority-selection', undefined);
  const [detailId, setDetailId] = useFileViewState<string | undefined>(owner, 'netlog-problems', 'detail', undefined);
  const triggerRef = useRef<HTMLElement>(null);
  const browseId = useId();
  const priorities = useMemo(() => suppliedPriorities ?? getNetlogPriorityFindings(summary, requests), [summary, requests, suppliedPriorities]);
  const representativeCardId = priorities.find(item => item.useLightRetest)?.conclusion.relatedCardIds[0];
  const groups = useMemo(() => browseOpen ? groupNetlogFindings(summary, representativeCardId) : [], [summary, representativeCardId, browseOpen]);
  const search = query.trim().toLocaleLowerCase();
  const matching = useMemo(() => groups.flatMap(group => {
    const card = !search || `${group.title} ${group.impact}`.toLocaleLowerCase().includes(search) ? group.cards[0]
      : group.cards.find(item => [item.conclusion, item.scope.summary, ...(item.relatedRequestIds || []),
        ...item.evidence.map(evidence => `${evidence.label} ${evidence.value}`)].join(' ').toLocaleLowerCase().includes(search));
    return card ? [{ group, card }] : [];
  }), [groups, search]);
  const focused = priorities.find(item => item.conclusion.id === selectedId) || priorities[0];
  const current = focused?.conclusion;
  const showRepresentative = Boolean(focused?.useLightRetest);
  const relatedIds = new Set(current?.relatedCardIds);
  const cards = summary.expertCards.filter(card => relatedIds.has(card.id)
    && (!showRepresentative || card.id === current?.relatedCardIds[0]));
  const detail = summary.expertCards.find(card => card.id === detailId);
  const evidence = current ? [...current.keyEvidence, ...cards.flatMap(card => card.evidence)] : [];
  const requestIds = Array.from(new Set([...evidence.flatMap(item => item.requestIds || []),
    ...cards.flatMap(card => card.relatedRequestIds || [])]));
  // Aggregated conclusions may retain only request references. Resolve their
  // actual URL_REQUEST sources from retained events rather than equating IDs.
  const sourceIds = Array.from(new Set(cards.flatMap(card => [
    ...(card.relatedSourceIds || []), ...card.evidence.flatMap(item => item.sourceIds || []),
  ]).concat(requests.filter(request => requestIds.includes(request.id))
    .flatMap(request => request.events.filter(event => event.source.typeName === 'URL_REQUEST')
      .map(event => event.source.id)))));
  const eventIds = Array.from(new Set(evidence.flatMap(item => item.eventIds || [])));
  const conflicts = cards.flatMap(card => card.evidence).filter(item => item.conflictWith);
  const showIndex = priorities.length > 1;
  const browseToggle = (summary.expertCards.length > 0 || summary.headline.length > 0) && (
    <Button className="netlog-problems__browse" type="link" size="small" aria-expanded={browseOpen}
      aria-controls={browseOpen ? browseId : undefined} onClick={() => setBrowseOpen(open => !open)}>
      {browseOpen ? '收起全部发现' : '查看全部发现'}
    </Button>
  );
  const copyCurrent = (action: string, observation: string) => {
    if (!current || !onCopyHandoff) return;
    const lines = [
      current.title, current.problem, current.impact,
      ...current.keyEvidence.map(item => `${item.label} · ${item.value}`),
      requestIds.length ? `请求 ID · ${requestIds.join('、')}` : '',
      sourceIds.length ? `Source · ${sourceIds.join('、')}` : '',
      eventIds.length ? `事件 · ${eventIds.join('、')}` : '',
      `处置步骤 · ${action}`, `复测记录 · ${observation}`,
      ...current.missingInfo.map(item => `待核对 · ${item.title}`),
    ];
    onCopyHandoff(sanitizeDiagnosisText(lines.filter(Boolean).join('\n')));
  };

  return <section className={`netlog-problems${showIndex ? ' has-index' : ''}`} aria-label="重点问题与原证据">
    {showIndex && <div className="netlog-problems__rail">
      <aside className="netlog-problems__index">
        <h3>重点问题</h3>
        {priorities.map(({ conclusion }, index) => <button key={conclusion.id} type="button"
          aria-pressed={current?.id === conclusion.id} onClick={() => setSelectedId(conclusion.id)}>
          <Tag data-kind={conclusion.kind}>{index === 0 ? '优先处理' : conclusionStatus[conclusion.kind]}</Tag>
          <strong>{conclusion.title}</strong><small>{conclusion.impact}</small>
        </button>)}
      </aside>
      {browseToggle}
    </div>}
    {current ? <article className="netlog-problems__detail">
      <div className="netlog-problems__result">
        <div className="netlog-problems__result-label">
          <h3>结论</h3>
          <Tag data-kind={current.kind}>{conclusionStatus[current.kind]}</Tag>
        </div>
        <h4>{current.title}</h4>
        <p>{current.problem}</p>
      </div>
      <section><h4>影响范围</h4><p>{current.impact}</p></section>
      <section>
        <h4>原证据与判断边界</h4>
        {current.keyEvidence.length > 0 ? <dl className="netlog-problems__evidence">
          {current.keyEvidence.map((item, index) => <div key={index}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
        </dl> : <p>{current.reason}</p>}
        <div className="netlog-problems__links">
          {requestIds.length > 0 && onOpenRequests && <Button size="small" onClick={() => onOpenRequests(requestIds)}>
            {showRepresentative && focused?.representativeRequestId !== undefined ? '代表请求' : '请求'} #{requestIds[0]}{requestIds.length > 1 ? ` 等 ${requestIds.length} 项` : ''}
          </Button>}
          {eventIds.length > 0 && onOpenEvidence && <Button size="small" onClick={() => onOpenEvidence([], [eventIds[0]])}>
            原事件 {eventIds[0]}
          </Button>}
          {sourceIds.length > 0 && onOpenEvidence && <Button size="small" onClick={() => onOpenEvidence([sourceIds[0]], [])}>
            Source #{sourceIds[0]}
          </Button>}
          {cards.length > 0 && <Button size="small" onClick={event => {
            triggerRef.current = event.currentTarget; setDetailId(cards[0].id);
          }}>完整支持证据与反证</Button>}
        </div>
        {(conflicts.length > 0 || current.missingInfo.length > 0) && (
          <details className="netlog-problems__boundary">
            <summary>判断限制与待补证据</summary>
            <ul>
              {conflicts.map((item, index) => <li key={`conflict-${index}`}>{item.label}：{item.value}</li>)}
              {current.missingInfo.map(item => <li key={item.id}><strong>{item.title}</strong> · {item.reason}</li>)}
            </ul>
          </details>
        )}
      </section>
      <NetlogFocusedAction key={current.id} summary={summary} conclusion={current}
        useLightRetest={Boolean(focused?.useLightRetest)} onRecordTextChange={onRecordTextChange}
        onCopyHandoff={onCopyHandoff ? copyCurrent : undefined} />
      {!showIndex && browseToggle}
    </article> : <div className="netlog-problems__detail">
      <h3>结论</h3>
      <p>本次采集未形成可优先处置的网络问题。当前判断以已解析范围为准。</p>
      {onCopyHandoff && <Button size="small" onClick={() => onCopyHandoff('本次采集未形成可优先处置的网络问题。尚未执行复测。')}>复制转交摘要</Button>}
      {browseToggle}
    </div>}
    {browseOpen && <section className="netlog-problems__all" id={browseId} aria-label="全部发现">
        <input aria-label="搜索全部 NetLog 问题" placeholder="搜索问题或证据"
          value={query} onChange={event => { setQuery(event.target.value); setLimit(10); }} />
        <ul>{matching.slice(0, limit).map(({group, card}) => <li key={group.id}>
          <Button type="link" onClick={event => {
            triggerRef.current = event.currentTarget;
            setDetailId(card.id);
          }}>{group.title}</Button>
          <small>{group.impact}</small>
        </li>)}</ul>
        {!matching.length && <p role="status">没有匹配的发现。</p>}
        {matching.length > limit && <Button size="small" onClick={() => setLimit(previous => previous + 10)}>
          显示更多发现（{limit} / {matching.length} 组）
        </Button>}
    </section>}
    <WorkbenchDetail open={!!detail} onClose={() => setDetailId(undefined)} triggerRef={triggerRef}>
      {detail && <DiagnosticCard card={detail} />}
    </WorkbenchDetail>
  </section>;
};

export default NetlogProblemOverview;
