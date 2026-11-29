import React, { Suspense, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Button, Drawer, Radio, Segmented, Select, Space } from 'antd';
import { LinkOutlined, SwapOutlined } from '@ant-design/icons';
import type { NavigationIntent } from '../../contexts/NavigationContext';
import { NavigationProvider, RelationshipNavigationBridge } from '../../contexts/NavigationContext';
import {
  isRelationshipSourceCurrent, relationshipSourceKey, type RelationshipSource,
} from '../../contexts/fileRelationships';
import { retryableLazy } from './retryableLazy';
import ComparisonConditionsForm from './ComparisonConditions';
import { COMPARISON_CONDITIONS, type ComparisonConditions } from '../../diagnosis/shared/comparisonConditions';
import type { AcceptedComparison, CompareMode, CompareSource } from './BaselineCompareTab';
import { retainNetworkReportBudget, releaseNetworkReportBudget } from '../../workers/networkReportBudgetOwnership';

const CombinedEntry = retryableLazy<React.ComponentProps<typeof import('../netlog/EvidenceChainTab').CombinedEvidenceEntry>>(async () => {
  const module = await import('../netlog/EvidenceChainTab');
  return { default: module.CombinedEvidenceEntry };
});
const ComparisonEntry = retryableLazy(() => import('./BaselineCompareTab'));
type Slot = 'baselineHar' | 'currentHar' | 'baselineNetlog' | 'currentNetlog';
interface Relationship {
  id: number;
  kind: 'combined' | 'ab';
  mode: CompareMode;
  slots: Partial<Record<Slot, RelationshipSource>>;
  conditions: ComparisonConditions;
}

const FileRelationshipsWorkbench: React.FC<{
  sources: RelationshipSource[];
  home: boolean;
  active: boolean;
  busy: boolean;
  releasingSessionIds?: string[];
  homeHost?: HTMLDivElement | null;
  onShow: () => void;
  onVisit: (sessionId: string) => void;
}> = ({ sources, home, active, busy, releasingSessionIds, homeHost, onShow, onVisit }) => {
  const [formOpen, setFormOpen] = useState(false);
  const [kind, setKind] = useState<'combined' | 'ab'>('combined');
  const [mode, setMode] = useState<CompareMode>('har');
  const [selection, setSelection] = useState<Partial<Record<Slot, string>>>({});
  const [conditions, setConditions] = useState<ComparisonConditions>({});
  const [relationships, setRelationships] = useState<Relationship[]>([]);
  const [selectedId, setSelectedId] = useState<number>();
  const [error, setError] = useState<string>();
  const [visit, setVisit] = useState<RelationshipSource>();
  const nextId = useRef(0);
  const retainedReports = useRef(new Set<object>());
  useLayoutEffect(() => {
    const next = new Set<object>(relationships.flatMap(relation =>
      Object.values(relation.slots).map(source => source.result)));
    if (visit) next.add(visit.result);
    for (const report of next) if (!retainedReports.current.has(report)) retainNetworkReportBudget(report);
    for (const report of retainedReports.current) if (!next.has(report)) releaseNetworkReportBudget(report);
    retainedReports.current = next;
  }, [relationships, visit]);
  useLayoutEffect(() => () => {
    retainedReports.current.forEach(releaseNetworkReportBudget);
    retainedReports.current.clear();
  }, []);
  useLayoutEffect(() => {
    if (!releasingSessionIds?.length) return;
    // Explicit release drops retained results and navigation closures, including
    // inactive relationships. A changed revision alone still keeps its audit.
    const affected = (relation: Relationship) => Object.values(relation.slots)
      .some(source => releasingSessionIds.includes(source.sessionId));
    setRelationships(previous => previous.some(affected) ? previous.filter(relation => !affected(relation)) : previous);
    setVisit(previous => previous && releasingSessionIds.includes(previous.sessionId) ? undefined : previous);
    setSelection(previous => {
      const next = { ...previous };
      let changed = false;
      for (const slot of ['baselineHar', 'currentHar', 'baselineNetlog', 'currentNetlog'] as const) {
        const key = next[slot];
        if (key && releasingSessionIds.some(id => key.startsWith(`${id}:`))) {
          delete next[slot];
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [releasingSessionIds]);
  const selected = relationships.find(relation => relation.id === selectedId);
  const selectedSources = selected ? Object.values(selected.slots) : [];
  const current = selectedSources.length > 0 && selectedSources.every(source => isRelationshipSourceCurrent(source, sources));
  const effectiveMode = kind === 'combined' ? 'combined' : mode;
  const slots: Array<{ key: Slot; type: CompareSource; label: string }> = kind === 'combined'
    ? [{ key: 'currentHar', type: 'har', label: '关联 HAR' }, { key: 'currentNetlog', type: 'netlog', label: '关联 NetLog' }]
    : [
      ...(effectiveMode !== 'netlog' ? [
        { key: 'baselineHar' as const, type: 'har' as const, label: '正常侧 HAR' },
        { key: 'currentHar' as const, type: 'har' as const, label: '异常侧 HAR' },
      ] : []),
      ...(effectiveMode !== 'har' ? [
        { key: 'baselineNetlog' as const, type: 'netlog' as const, label: '正常侧 NetLog' },
        { key: 'currentNetlog' as const, type: 'netlog' as const, label: '异常侧 NetLog' },
      ] : []),
    ];
  const draftSources = slots.map(slot => sources.find(source =>
    source.type === slot.type && relationshipSourceKey(source) === selection[slot.key]));
  const ready = draftSources.every(Boolean) && new Set(draftSources.map(source => source && relationshipSourceKey(source))).size === slots.length;
  const create = () => {
    if (!ready || busy) return;
    const acceptedSlots: Relationship['slots'] = {};
    slots.forEach((slot, index) => { acceptedSlots[slot.key] = draftSources[index]; });
    const relation = { id: ++nextId.current, kind, mode: effectiveMode, slots: acceptedSlots, conditions: { ...conditions } };
    setRelationships(previous => [...previous, relation]);
    setSelectedId(relation.id);
    setVisit(undefined);
    setError(undefined);
    setFormOpen(false);
    onShow();
  };
  const open = (source: RelationshipSource | undefined, intent: NavigationIntent) => {
    if (!source || busy || !isRelationshipSourceCurrent(source, sources)) {
      setError('证据所属文件或修订已失效，请重新选择当前文件建立关系。');
      return;
    }
    source.navigate({ ...intent, fileType: source.type, targetFile: source.identity });
    setVisit(source);
    onVisit(source.sessionId);
  };
  const routeCombined = (intent: NavigationIntent) => {
    const type = intent.fileType ?? intent.evidenceSource;
    const source = selectedSources.find(item => item.type === type
      && (!intent.targetFile || (item.identity.fileKey === intent.targetFile.fileKey
        && item.identity.fileRevision === intent.targetFile.fileRevision)));
    open(source, intent);
  };
  const comparison: AcceptedComparison | undefined = selected?.kind === 'ab' ? {
    mode: selected.mode,
    baselineHar: selected.slots.baselineHar?.type === 'har' ? selected.slots.baselineHar.result : null,
    currentHar: selected.slots.currentHar?.type === 'har' ? selected.slots.currentHar.result : null,
    baselineNetlog: selected.slots.baselineNetlog?.type === 'netlog' ? selected.slots.baselineNetlog.result : null,
    currentNetlog: selected.slots.currentNetlog?.type === 'netlog' ? selected.slots.currentNetlog.result : null,
    conditions: selected.conditions,
  } : undefined;
  const selectedHar = selected?.slots.currentHar;
  const selectedNetlog = selected?.slots.currentNetlog;
  const relationshipLinks = <Space wrap className="relationship-saved-links">
    {relationships.map(relation => <Button key={relation.id} disabled={busy} onClick={() => {
      setSelectedId(relation.id);
      setVisit(undefined);
      onShow();
    }}>{relation.kind === 'combined' ? 'Combined' : 'A/B'} #{relation.id}</Button>)}
  </Space>;
  const navigation = <div className="relationship-navigation">
    <h2>文件关系与 A/B</h2>
    <div className="relationship-start-actions">
      <Button icon={<LinkOutlined aria-hidden="true" />} disabled={busy} aria-expanded={formOpen && kind === 'combined'}
        onClick={() => { setKind('combined'); setFormOpen(true); }}>建立联合诊断</Button>
      <Button icon={<SwapOutlined aria-hidden="true" />} disabled={busy} aria-expanded={formOpen && kind === 'ab'}
        onClick={() => { setKind('ab'); setFormOpen(true); }}>发起 A/B</Button>
    </div>
    {relationshipLinks}
    {!relationships.length && <p>尚未建立关系；各文件仍按独立任务分析。</p>}
  </div>;
  const content = (
    <>
      {visit && !active && !home && <div className="relationship-return">
        <Button onClick={() => {
          if (isRelationshipSourceCurrent(visit, sources)) visit.back();
          setVisit(undefined);
          onShow();
        }}>返回关系结果并恢复原文件位置</Button>
      </div>}
      {home && homeHost && createPortal(navigation, homeHost)}
      <section className={`file-relationships-workbench${home ? ' is-home' : ''}`} aria-label="文件关系与 A/B" hidden={!home && !active}>
        {home && !homeHost && navigation}
        {home && formOpen && <Drawer
          title={kind === 'combined' ? '建立联合诊断' : '发起 A/B 对比'}
          open placement="right" size="min(600px, 100vw)"
          getContainer={false} rootStyle={{ position: 'fixed' }}
          rootClassName="relationship-drawer home-workspace"
          mask={{ closable: false }} onClose={() => setFormOpen(false)}
          footer={<div className="relationship-drawer-actions">
            <Button onClick={() => setFormOpen(false)}>收起关系表单</Button>
            <Button type="primary" disabled={!ready || busy} onClick={create}>
              {kind === 'combined' ? '建立 Combined 关系' : '发起 A/B 对比'}
            </Button>
          </div>}>
          <p>选择已完成的独立文件。建立关系保留双方原报告、原始证据及导出；解除后仍可分别访问。</p>
          <Segmented value={kind} onChange={value => setKind(value as 'combined' | 'ab')}
            options={[{ label: '联合诊断', value: 'combined' }, { label: 'A/B 对比', value: 'ab' }]} />
          {kind === 'ab' && <Radio.Group value={mode} onChange={event => setMode(event.target.value)}
            options={[{ label: 'HAR', value: 'har' }, { label: 'NetLog', value: 'netlog' }, { label: 'Combined', value: 'combined' }]} />}
          {kind === 'ab' && mode === 'combined' && <Alert type="info"
            message="联合 A/B 需要正常、异常双方的 HAR 与 NetLog 四份结果"
            description="如果导入受到本页资源预算限制，现有结果仍保留；可先做 HAR 或 NetLog 单来源对比。旧四槽上传入口仍在 NetLog 专家分析中。" />}
          {slots.map(slot => {
            const options = sources.filter(source => source.type === slot.type).map(source => ({
              value: relationshipSourceKey(source),
              label: `${source.name} · ${source.sessionId} · ${source.identity.fileKey} / r${source.identity.fileRevision}`,
            }));
            return <div className="relationship-file-picker" key={slot.key}>
              <span id={`relationship-slot-${slot.key}`}>{slot.label}</span>
              {options.length > 4
                ? <Select aria-labelledby={`relationship-slot-${slot.key}`} showSearch optionFilterProp="label"
                  value={selection[slot.key]} options={options}
                  onChange={value => setSelection(previous => ({ ...previous, [slot.key]: value }))} />
                : <Radio.Group aria-labelledby={`relationship-slot-${slot.key}`} value={selection[slot.key]} options={options}
                  onChange={event => setSelection(previous => ({ ...previous, [slot.key]: event.target.value }))} />}
              {!options.length && <span>请先独立导入 {slot.type === 'har' ? 'HAR' : 'NetLog'} 文件</span>}
            </div>;
          })}
          <ComparisonConditionsForm value={conditions} onChange={setConditions} />
          <p>双方须选择不同文件；条件未知或不同会保留限制。A/B 差异只作线索，不代表根因。</p>
        </Drawer>}
        {!home && <><h2>文件关系与 A/B</h2>{relationshipLinks}</>}
        {error && <Alert type="warning" message={error} />}
        {selected && <div hidden={home && Boolean(homeHost)}>
          <h3>{selected.kind === 'combined' ? 'Combined 联合诊断' : '正常/异常 A/B 对比'} #{selected.id}</h3>
          <div className="relationship-identities">
            {Object.entries(selected.slots).map(([slot, source]) => <div key={slot}>
              <strong>{slot.startsWith('baseline') ? '正常侧' : selected.kind === 'ab' ? '异常侧' : '关联文件'} {source.type.toUpperCase()}</strong>
              <span>{source.name} · {source.identity.fileKey} / r{source.identity.fileRevision}</span>
              <Button disabled={!isRelationshipSourceCurrent(source, sources) || busy} onClick={() => open(source, {
                tab: source.type === 'har' ? 'summary' : 'conclusion',
                source: 'relationship-independent-report',
              })}>查看独立报告与导出</Button>
              <Button disabled={!isRelationshipSourceCurrent(source, sources) || busy} onClick={() => open(source, {
                tab: source.type === 'har' ? 'raw-evidence' : 'raw',
              })}>查看原始证据</Button>
            </div>)}
          </div>
          <p>{COMPARISON_CONDITIONS.map(([key, label]) =>
            `${label}：${selected.conditions[key] === 'same' ? '人工声明一致' : selected.conditions[key] === 'different' ? '不同' : '未知'}`).join('；')}</p>
          <Button disabled={busy} onClick={() => {
            setRelationships(previous => previous.filter(relation => relation.id !== selected.id));
            setSelectedId(undefined);
            setVisit(undefined);
            setError(undefined);
          }}>{selected.kind === 'combined' ? '解除 Combined 关系' : '结束 A/B 对比'}</Button>
          {!current && <Alert type="warning" message="关系中的文件修订已失效；独立结果仍保留，请从当前文件重新建立关系。" style={{ marginTop: 12 }} />}
          <div hidden={!current}>
            <NavigationProvider>
              <RelationshipNavigationBridge navigateTo={routeCombined}>
                <Suspense fallback={<p role="status">正在加载关系分析…</p>}>
                  {selected.kind === 'combined' && selectedHar?.type === 'har' && selectedNetlog?.type === 'netlog'
                    ? <CombinedEntry key={selected.id} harResult={selectedHar.result} netlogResult={selectedNetlog.result} conditions={selected.conditions} />
                    : comparison && <ComparisonEntry key={selected.id} accepted={comparison}
                      onOpenRequest={(side, source, requestId) => open(
                        selected.slots[`${side}${source === 'har' ? 'Har' : 'Netlog'}`], {
                          tab: 'requests', filters: { requestId }, highlight: { requestIds: [requestId] },
                        })} />}
                </Suspense>
              </RelationshipNavigationBridge>
            </NavigationProvider>
          </div>
        </div>}
        {!home && !relationships.length && <p>尚未建立关系；各文件仍按独立任务分析。</p>}
      </section>
    </>
  );
  // Only the navigation is portalled into the file rail. The result owner
  // stays mounted in one place across drawer, home and evidence transitions.
  return content;
};

export default FileRelationshipsWorkbench;
