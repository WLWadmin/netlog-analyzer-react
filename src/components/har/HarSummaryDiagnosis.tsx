import React, { useMemo, useRef, useState } from 'react';
import { Card, Tag, Badge, Table, Progress, Collapse, Tooltip, Row, Col } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  MedicineBoxOutlined,
  GlobalOutlined,
  ApiOutlined,
  ClockCircleOutlined,
  WarningOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  SafetyOutlined,
  CompressOutlined,
  CloudOutlined,
  LinkOutlined,
  DesktopOutlined,
  WifiOutlined,
  ThunderboltOutlined,
  QuestionCircleOutlined,
  ArrowRightOutlined,
} from '@ant-design/icons';
import { HarAnalysisResult, HarRequestEntry, HarTimingPhaseKey, formatBytes, formatHarTime, categoryStyle, statusStyle, getHarResponseStatus } from '../../harParser';
import { diagnoseHar, type HarDiagnosisResult, type TopRequest, type NetworkPhaseStatus } from '../../harDiagnosis';
import { HealthAssessmentCard } from '../shared/HealthAssessmentCard';
import { CHART_COLORS } from '../../constants/chartColors';
import { buildFinalDiagnosisSummary, buildHarDiagnosisSummary } from '../../diagnosis/shared';
import { extractDnsIpEvidenceFromHar } from '../../diagnosis/ipEvidence';
import DiagnosisPanel from '../shared/DiagnosisPanel';
import FinalDiagnosisPanel, { FinalDiagnosisReferencePanel } from '../shared/FinalDiagnosisPanel';
import DnsAndIpEvidencePanel from '../shared/DnsAndIpEvidencePanel';
import { getHarRequestIssue, type HarRequestIssue } from '../../diagnosis/shared/harRequestIssue';

interface HarSummaryDiagnosisProps {
  result: HarAnalysisResult;
  showInteractiveGuide?: boolean;
}

// ========== 工具函数 ==========

function statusToColor(status: NetworkPhaseStatus['status']): string {
  switch (status) {
    case 'healthy': return CHART_COLORS.semantic.success;
    case 'warning': return CHART_COLORS.semantic.warning;
    case 'critical': return CHART_COLORS.semantic.error;
    case 'unknown': return 'var(--text-muted)';
  }
}

function statusToText(status: NetworkPhaseStatus['status']): string {
  switch (status) {
    case 'healthy': return '正常';
    case 'warning': return '偏高';
    case 'critical': return '严重';
    case 'unknown': return '无可用数据';
  }
}

function attributionIcon(type: string): React.ReactNode {
  switch (type) {
    case 'client': return <DesktopOutlined />;
    case 'network': return <WifiOutlined />;
    case 'server': return <ApiOutlined />;
    case 'cdn': return <CloudOutlined />;
    case 'dns': return <GlobalOutlined />;
    default: return <QuestionCircleOutlined />;
  }
}

function attributionColor(type: string): string {
  switch (type) {
    case 'client': return '#0ea5e9';
    case 'network': return '#fbbf24';
    case 'server': return '#f87171';
    case 'cdn': return '#a78bfa';
    case 'dns': return '#22d3ee';
    default: return '#8892a4';
  }
}

const FAILURE_KIND_LABELS: Partial<Record<HarRequestIssue['kind'], string>> = {
  'net-error': '网络错误',
  blocked: '浏览器或安全策略阻止',
  'server-error': '服务端错误',
  auth: '鉴权或权限问题',
  'http-error': 'HTTP 请求错误',
  cors: 'CORS / 预检疑似失败',
  'status-zero': '浏览器未拿到 HTTP 响应',
  'unknown-failure': '未知失败',
};

const PHASE_LABELS: Record<HarTimingPhaseKey, string> = {
  blocked: 'Queueing',
  dns: 'DNS',
  connect: 'TCP 建连',
  ssl: 'TLS',
  send: '请求发送',
  wait: 'Waiting',
  receive: '下载',
};

interface MustSeeInsight {
  title: string;
  value: string;
  detail: string;
  color: string;
}

function shortRequestName(entry: HarRequestEntry): string {
  try {
    const url = new URL(entry.url);
    const path = url.pathname && url.pathname !== '/' ? url.pathname.split('/').filter(Boolean).slice(-1)[0] || url.pathname : '/';
    return `${url.hostname}${path === '/' ? '/' : `/${path}`}`;
  } catch {
    return `${entry.domain}/${(entry.name || '').split('?')[0]}`.replace(/\/+$/, '/');
  }
}

function buildMustSeeInsights(entries: HarRequestEntry[], diagnosis: HarDiagnosisResult): MustSeeInsight[] {
  const outcomeCount = entries.filter(entry => getHarResponseStatus(entry) !== undefined || entry.isFailed).length;
  const noPhaseData = diagnosis.networkStatus.every(phase => phase.validCount === 0);
  const issueItems = entries.map(entry => ({ entry, issue: getHarRequestIssue(entry) }));

  const slowByPhase = new Map<HarTimingPhaseKey, { count: number; maxMs: number; entry: HarRequestEntry }>();
  issueItems.forEach(({ entry, issue }) => {
    if (issue.kind !== 'slow' || !issue.phase) return;
    const current = slowByPhase.get(issue.phase);
    const duration = issue.durationMs || 0;
    if (!current) {
      slowByPhase.set(issue.phase, { count: 1, maxMs: duration, entry });
      return;
    }
    current.count++;
    if (duration > current.maxMs) {
      current.maxMs = duration;
      current.entry = entry;
    }
  });

  const primarySlow = Array.from(slowByPhase.entries())
    .sort((a, b) => b[1].count - a[1].count || b[1].maxMs - a[1].maxMs)[0];

  const failureByKind = new Map<HarRequestIssue['kind'], number>();
  issueItems.forEach(({ issue }) => {
    if (!FAILURE_KIND_LABELS[issue.kind]) return;
    failureByKind.set(issue.kind, (failureByKind.get(issue.kind) || 0) + 1);
  });

  const failureText = Array.from(failureByKind.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([kind, count]) => `${count} 个${FAILURE_KIND_LABELS[kind]}`)
    .join('，');

  return [
    primarySlow ? {
      title: '最主要慢因',
      value: `${primarySlow[1].count} 个请求集中在 ${PHASE_LABELS[primarySlow[0]]}`,
      detail: `最慢 ${formatHarTime(primarySlow[1].maxMs)}，代表请求 ${shortRequestName(primarySlow[1].entry)}。`,
      color: '#f59e0b',
    } : {
      title: '最主要慢因',
      value: noPhaseData ? '无可用阶段数据' : '可用数据中未发现集中慢因',
      detail: noPhaseData ? '无法判断耗时集中在哪个阶段，请补采 Timing。' : '仅基于可用 Timing；未记录的阶段不能据此排除异常。',
      color: noPhaseData ? 'var(--text-muted)' : '#15803d',
    },
    failureText ? {
      title: '失败请求原因',
      value: failureText,
      detail: '按请求级主问题类型聚合，未在摘要层重新判断状态码或 timing。',
      color: '#ef4444',
    } : {
      title: '失败请求原因',
      value: outcomeCount > 0 ? '可用结果中未记录明确失败' : '请求结果无可用数据',
      detail: `结果覆盖 ${outcomeCount}/${entries.length}；缺失结果无法判断。`,
      color: 'var(--text-muted)',
    },
    {
      title: '需要补充证据',
      value: 'HAR 说明请求现象',
      detail: '若要确认 DNS、TLS、代理或系统网络栈原因，请补充 NetLog。',
      color: '#0ea5e9',
    },
  ];
}

// ========== 子组件 ==========

/** 模块标题 */
const SectionTitle: React.FC<{ icon: React.ReactNode; title: string; extra?: React.ReactNode }> = ({ icon, title, extra }) => (
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>
      <span style={{ color: 'var(--accent-blue)', fontSize: 16 }}>{icon}</span>
      {title}
    </div>
    {extra}
  </div>
);

/** 网络阶段状态卡片 */
const PhaseCard: React.FC<{ phase: NetworkPhaseStatus }> = ({ phase }) => {
  const color = statusToColor(phase.status);
  return (
    <div
      style={{
        padding: '14px 16px',
        background: 'var(--bg-surface)',
        borderRadius: 10,
        border: `1px solid ${phase.status === 'healthy' || phase.status === 'unknown' ? 'var(--border-color)' : color + '30'}`,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{phase.label}</span>
        <Tag color={color} style={{ fontWeight: 600, fontSize: 12 }}>{statusToText(phase.status)}</Tag>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>平均 <strong style={{ color: 'var(--text-primary)' }}>{phase.validCount ? `${phase.avgMs}ms` : '无可用数据'}</strong>（{phase.validCount}/{phase.totalCount}）</span>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>P95 <strong style={{ color: 'var(--text-primary)' }}>{phase.validCount ? `${phase.p95Ms}ms` : '无可用数据'}</strong>（{phase.validCount}/{phase.totalCount}）</span>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>最大 <strong style={{ color: 'var(--text-primary)' }}>{phase.validCount ? `${phase.maxMs}ms` : '无可用数据'}</strong>（{phase.validCount}/{phase.totalCount}）</span>
      </div>
      {phase.slowCount > 0 && (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          慢请求 <strong style={{ color }}>{phase.slowCount}</strong> 个
          {phase.slowDomains.length > 0 && (
            <span> · 涉及域名 {phase.slowDomains.slice(0, 3).join('、')}{phase.slowDomains.length > 3 ? ' 等' : ''}</span>
          )}
        </div>
      )}
    </div>
  );
};

/** HTTP 状态分布条 */
const StatusBar: React.FC<{ diag: HarDiagnosisResult }> = ({ diag }) => {
  const { httpStatus } = diag;
  const total = httpStatus.count1xx + httpStatus.count2xx + httpStatus.count3xx + httpStatus.count4xx + httpStatus.count5xx + httpStatus.count0;
  const segments = [
    { key: '1xx', count: httpStatus.count1xx, color: CHART_COLORS.phases.dns, label: '1xx' },
    { key: '2xx', count: httpStatus.count2xx, color: CHART_COLORS.semantic.success, label: '2xx' },
    { key: '3xx', count: httpStatus.count3xx, color: CHART_COLORS.phases.dns, label: '3xx' },
    { key: '4xx', count: httpStatus.count4xx, color: CHART_COLORS.semantic.warning, label: '4xx' },
    { key: '5xx', count: httpStatus.count5xx, color: CHART_COLORS.semantic.error, label: '5xx' },
    { key: '0', count: httpStatus.count0, color: '#fb7185', label: '失败(0)' },
  ].filter(s => s.count > 0);

  return (
    <div>
      <div>{total === 0 ? 'HTTP 状态无可用数据' : '已知 HTTP 状态分布'} · 覆盖 {total}/{httpStatus.total}</div>
      <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', marginBottom: 10 }}>
        {segments.map(s => (
          <Tooltip key={s.key} title={`${s.label}: ${s.count} (${((s.count / total) * 100).toFixed(1)}%)`}>
            <div style={{ width: `${(s.count / total) * 100}%`, background: s.color, transition: 'width 0.3s' }} />
          </Tooltip>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        {segments.map(s => (
          <div key={s.key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: s.color }} />
            <span style={{ color: 'var(--text-secondary)' }}>{s.label}</span>
            <strong style={{ color: 'var(--text-primary)' }}>{s.count}</strong>
          </div>
        ))}
      </div>
    </div>
  );
};

/** 慢请求分类横向条形图 */
const SlowBreakdownBars: React.FC<{ diag: HarDiagnosisResult }> = ({ diag }) => {
  const { slowBreakdown } = diag;
  const items = [
    { label: 'DNS 解析', count: slowBreakdown.dnsSlow, color: CHART_COLORS.phases.dns },
    { label: 'TCP 建连', count: slowBreakdown.connectSlow, color: CHART_COLORS.phases.connect },
    { label: 'TLS 握手', count: slowBreakdown.sslSlow, color: CHART_COLORS.phases.ssl },
    { label: 'Waiting', count: slowBreakdown.ttfbSlow, color: CHART_COLORS.phases.wait },
    { label: '下载', count: slowBreakdown.receiveSlow, color: CHART_COLORS.phases.download },
    { label: '排队', count: slowBreakdown.blockedSlow, color: CHART_COLORS.phases.send },
  ].filter(i => i.count > 0);

  const max = Math.max(...items.map(i => i.count), 1);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {items.map(item => (
        <div key={item.label} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ width: 70, fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right', flexShrink: 0 }}>{item.label}</span>
          <div style={{ flex: 1, height: 18, background: 'var(--bg-base)', borderRadius: 4, overflow: 'hidden' }}>
            <div style={{ width: `${(item.count / max) * 100}%`, height: '100%', background: item.color, borderRadius: 4, transition: 'width 0.4s ease' }} />
          </div>
          <span style={{ width: 40, fontSize: 12, fontWeight: 600, color: 'var(--text-primary)', textAlign: 'right', flexShrink: 0 }}>{item.count}</span>
        </div>
      ))}
      {items.length === 0 && (
        <div style={{ fontSize: 13, color: 'var(--text-muted)', textAlign: 'center', padding: '12px 0' }}>当前可用阶段未形成慢阶段计数；缺失阶段无法判断</div>
      )}
    </div>
  );
};

/** Top 请求表格列定义 */
function useTopRequestColumns(): ColumnsType<TopRequest> {
  return [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
      render: (name: string, r) => (
        <Tooltip title={r.url}>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13, color: 'var(--accent-blue)' }}>
            {name || '-'}
          </span>
        </Tooltip>
      ),
    },
    {
      title: '域名',
      dataIndex: 'domain',
      key: 'domain',
      width: 180,
      ellipsis: true,
      render: (d: string) => <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{d}</span>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 70,
      align: 'center',
      render: (s?: number) => {
        if (s === undefined) {
          return <Tag style={{ border: 'none', fontWeight: 600, fontSize: 12 }}>未记录</Tag>;
        }
        const st = statusStyle(s);
        return <Tag style={{ color: st.color, background: st.bg, border: 'none', fontWeight: 600, fontSize: 12 }}>{s === 0 ? '失败' : s}</Tag>;
      },
    },
    {
      title: '耗时',
      dataIndex: 'time',
      key: 'time',
      width: 90,
      align: 'right',
      render: (t: number) => <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)' }}>{formatHarTime(t)}</span>,
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 90,
      align: 'right',
      render: (s: number) => <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)' }}>{formatBytes(s)}</span>,
    },
  ];
}

// ========== 主组件 ==========

const HarSummaryDiagnosis: React.FC<HarSummaryDiagnosisProps> = ({ result, showInteractiveGuide = true }) => {
  const diag = useMemo(() => diagnoseHar(result), [result]);
  const topColumns = useTopRequestColumns();
  const mustSeeInsights = useMemo(() => buildMustSeeInsights(result.entries, diag), [result.entries, diag]);
  const [expandedAttributions, setExpandedAttributions] = useState<string[]>([]);

  // 为 HealthAssessmentCard 构造数据
  const healthAssessment = useMemo(() => {
    const findings = diag.findings.map(text => {
      let severity: 'info' | 'warning' | 'error' = 'info';
      let icon: string = 'ℹ️';
      if (text.includes('无可用数据') || text.includes('数据不完整') || text.includes('矛盾')) {
        icon = 'ℹ️';
      } else if (text.includes('异常') || text.includes('严重') || text.includes('错误')) {
        severity = 'error';
        icon = '🚨';
      } else if (text.includes('偏高') || text.includes('慢') || text.includes('未启用') || text.includes('重复')) {
        severity = 'warning';
        icon = '⚠️';
      } else {
        icon = '✅';
      }
      return { icon, text, severity };
    });

    return {
      status: diag.overallStatus,
      score: diag.healthScore,
      summary: diag.summary,
      findings,
      suggestions: diag.suggestions.map(s => `${s.title}：${s.detail}`),
    };
  }, [diag]);

  // 统一诊断模型
  const diagnosisSummary = useMemo(() => buildHarDiagnosisSummary(result, diag), [result, diag]);
  const finalSummary = useMemo(() => buildFinalDiagnosisSummary(diagnosisSummary, 'har'), [diagnosisSummary]);
  const dnsIpEvidence = useMemo(() => extractDnsIpEvidenceFromHar(result), [result]);
  const [showExpertDiagnosis, setShowExpertDiagnosis] = useState(false);
  const expertDiagnosisRef = useRef<HTMLDivElement | null>(null);
  const showAndScrollExpertDiagnosis = () => {
    setShowExpertDiagnosis(true);
    window.setTimeout(() => {
      expertDiagnosisRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>

      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<ThunderboltOutlined />} title="三个必看结论" />
        <Row gutter={[12, 12]}>
          {mustSeeInsights.map(item => (
            <Col key={item.title} xs={24} md={8}>
              <div
                style={{
                  height: '100%',
                  padding: '14px 16px',
                  background: 'var(--bg-surface)',
                  border: `1px solid ${item.color}30`,
                  borderRadius: 10,
                  borderLeft: `3px solid ${item.color}`,
                }}
              >
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>{item.title}</div>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.4 }}>{item.value}</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6, marginTop: 8 }}>{item.detail}</div>
              </div>
            </Col>
          ))}
        </Row>
      </Card>

      {/* 最终诊断收敛层 */}
      {showInteractiveGuide && <FinalDiagnosisPanel
        finalSummary={finalSummary}
        onShowExpertDetails={showAndScrollExpertDiagnosis}
        hideReferenceConclusions
        title="网络问题处理"
        modeLabelOverride="已完成请求检查"
        expertButtonText="查看现象明细"
      />}

      <DnsAndIpEvidencePanel summary={dnsIpEvidence} />

      <FinalDiagnosisReferencePanel finalSummary={finalSummary} />

      {/* 完整诊断卡片：专家视图 */}
      <div ref={expertDiagnosisRef}>
        <Collapse
          activeKey={showExpertDiagnosis ? ['expert-diagnosis'] : []}
          onChange={keys => setShowExpertDiagnosis((keys as string[]).includes('expert-diagnosis'))}
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)', borderRadius: 12 }}
        >
          <Collapse.Panel header={`完整现象分析（共 ${diagnosisSummary.cards.length} 项）`} key="expert-diagnosis">
            <DiagnosisPanel summary={diagnosisSummary} />
          </Collapse.Panel>
        </Collapse>
      </div>

      {/* 原始诊断视图（保留原有详细统计） */}
      {Number.isFinite(diag.healthScore)
        ? <HealthAssessmentCard title="辅助健康评估（仅供参考）" assessment={healthAssessment} />
        : <Card title={`辅助健康评估：${diag.healthScoreUnavailableReason === 'phase-missing' ? '无可用阶段数据'
          : diag.healthScoreUnavailableReason === 'outcome-missing' ? '请求结果无可用数据' : '数据覆盖不足'}`}>{diag.summary}</Card>}

      {/* 2. 网络状态 */}
      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<WifiOutlined />} title="网络阶段状态" />
        <Row gutter={[12, 12]}>
          {diag.networkStatus.map(phase => (
            <Col key={phase.label} xs={24} sm={12} md={8}>
              <PhaseCard phase={phase} />
            </Col>
          ))}
        </Row>
      </Card>

      {/* 4. 请求异常分析 */}
      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<WarningOutlined />} title="请求异常分析" />
        <Row gutter={[24, 24]}>
          {/* HTTP 状态分布 */}
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 12 }}>HTTP 状态分布</div>
            <StatusBar diag={diag} />
          </Col>
          {/* 慢请求分类 */}
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 12 }}>慢请求分类（按阶段）</div>
            <SlowBreakdownBars diag={diag} />
          </Col>
        </Row>

        {/* 失败请求 Top */}
        {diag.failedRequests.length > 0 && (
          <div style={{ marginTop: 20 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
              <CloseCircleOutlined style={{ color: '#f87171' }} />
              失败请求 Top {Math.min(diag.failedRequests.length, 10)}
            </div>
            <Table
              columns={topColumns}
              dataSource={diag.failedRequests.slice(0, 10)}
              rowKey="id"
              size="small"
              pagination={false}
              scroll={{ x: 600 }}
              style={{ background: 'var(--bg-surface)', borderRadius: 8 }}
            />
          </div>
        )}

        {/* 慢请求 Top */}
        {diag.slowRequests.length > 0 && (
          <div style={{ marginTop: 20 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
              <ClockCircleOutlined style={{ color: '#fb923c' }} />
              慢请求 Top {Math.min(diag.slowRequests.length, 10)}
            </div>
            <Table
              columns={topColumns}
              dataSource={diag.slowRequests.slice(0, 10)}
              rowKey="id"
              size="small"
              pagination={false}
              scroll={{ x: 600 }}
              style={{ background: 'var(--bg-surface)', borderRadius: 8 }}
            />
          </div>
        )}
      </Card>

      {/* 5. 域名 / IP 分析 */}
      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<GlobalOutlined />} title="域名与 IP 分析" />
        <Row gutter={[24, 24]}>
          {/* 域名统计 */}
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 10 }}>
              域名分布 Top {Math.min(diag.domainStats.length, 8)}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {diag.domainStats.slice(0, 8).map(d => (
                <div key={d.domain} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', background: 'var(--bg-surface)', borderRadius: 6 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)', width: 24, textAlign: 'center', flexShrink: 0 }}>{d.count}</span>
                  <span style={{ fontSize: 13, color: 'var(--text-primary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.domain}</span>
                  {d.failedCount > 0 && <Tag color="error" style={{ fontSize: 11 }}>{d.failedCount} 失败</Tag>}
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>{d.knownSizeCount ? formatBytes(d.totalSize) : '无可用数据'} · 已知大小合计 · 覆盖 {d.knownSizeCount}/{d.count}</span>
                </div>
              ))}
            </div>
          </Col>
          {/* IP 统计 */}
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 10 }}>
              IP 分布 Top {Math.min(diag.ipStats.length, 8)}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {diag.ipStats.slice(0, 8).map(ip => (
                <div key={ip.ip} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', background: 'var(--bg-surface)', borderRadius: 6 }}>
                  <Tag
                    style={{
                      fontSize: 11,
                      border: 'none',
                      background: ip.type === 'private' ? '#fef08a20' : ip.type === 'loopback' ? '#e5e7eb' : '#dbeafe20',
                      color: ip.type === 'private' ? '#854d0e' : ip.type === 'loopback' ? '#374151' : '#1e40af',
                    }}
                  >
                    {ip.type === 'public' ? '公网' : ip.type === 'private' ? '内网' : ip.type === 'loopback' ? '本地' : ip.type === 'ipv6' ? 'IPv6' : '未知'}
                  </Tag>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-primary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ip.ip}</span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>{ip.count} 次</span>
                  {ip.failedCount > 0 && <Tag color="error" style={{ fontSize: 11 }}>{ip.failedCount} 失败</Tag>}
                </div>
              ))}
            </div>
          </Col>
        </Row>

        {/* 重复请求 */}
        {diag.duplicateRequests.length > 0 && (
          <div style={{ marginTop: 16, padding: '12px 14px', background: 'rgba(251, 191, 36, 0.06)', borderRadius: 8, border: '1px solid rgba(251, 191, 36, 0.2)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#fbbf24', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              <LinkOutlined />
              重复请求检测 · 显示前 {Math.min(10, diag.duplicateRequests.length)} / 共 {diag.duplicateRequests.length}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {diag.duplicateRequests.slice(0, 10).map(d => (
                <div key={d.url} style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }} title={d.url}>{d.url}</span>
                  <span style={{ color: '#fbbf24', fontWeight: 600, flexShrink: 0, marginLeft: 12 }}>×{d.count} · 已知重复大小 {d.knownWastedCount ? formatBytes(d.totalWasted) : '无可用数据'} · 覆盖 {d.knownWastedCount}/{d.count - 1}（不含首次请求）</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>

      {/* 6. 资源分析 */}
      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<ApiOutlined />} title="资源类型分析" />
        <Row gutter={[24, 24]}>
          <Col xs={24} md={12}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {diag.resourceStats.map(r => {
                const cs = categoryStyle(r.category);
                const maxCount = Math.max(...diag.resourceStats.map(x => x.count), 1);
                return (
                  <div key={r.category} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <Tag style={{ color: cs.color, background: cs.bg, border: 'none', fontWeight: 600, fontSize: 12, width: 70, textAlign: 'center' }}>
                      {r.category.toUpperCase()}
                    </Tag>
                    <div style={{ flex: 1, height: 16, background: 'var(--bg-base)', borderRadius: 4, overflow: 'hidden' }}>
                      <div style={{ width: `${(r.count / maxCount) * 100}%`, height: '100%', background: cs.color, borderRadius: 4, opacity: 0.7, transition: 'width 0.4s' }} />
                    </div>
                    <span style={{ width: 50, fontSize: 12, fontWeight: 600, color: 'var(--text-primary)', textAlign: 'right' }}>{r.count}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'right' }}>{r.knownSizeCount ? formatBytes(r.totalSize) : '无可用数据'} · 已知大小合计 · 覆盖 {r.knownSizeCount}/{r.count}</span>
                  </div>
                );
              })}
            </div>
          </Col>
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 10 }}>最大资源 Top 5</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {diag.largestResources.slice(0, 5).map(r => (
                <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', background: 'var(--bg-surface)', borderRadius: 6 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: categoryStyle(r.category).color, flexShrink: 0 }} />
                  <span style={{ fontSize: 12, color: 'var(--text-primary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.url}>{r.name}</span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>{formatBytes(r.size)}</span>
                </div>
              ))}
            </div>
          </Col>
        </Row>
      </Card>

      {/* 7. 缓存与压缩 */}
      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<CompressOutlined />} title="缓存与压缩" />
        <Row gutter={[24, 24]}>
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 12 }}>缓存命中率</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <Progress
                type="circle"
                percent={Number.isFinite(diag.cacheStats.cacheRate) ? diag.cacheStats.cacheRate : 0}
                size={80}
                strokeColor={diag.cacheStats.cacheRate > 50 ? CHART_COLORS.semantic.success : CHART_COLORS.semantic.warning}
                railColor="var(--bg-base)"
                format={p => <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>{Number.isFinite(diag.cacheStats.cacheRate) ? `${p}%` : '无可用数据'}</span>}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span>覆盖 {diag.cacheStats.validCount}/{diag.cacheStats.totalCount}</span>
                {diag.cacheStats.validCount > 0 && <>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>已缓存 <strong style={{ color: 'var(--text-primary)' }}>{diag.cacheStats.cachedCount}</strong> 个</span>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>未缓存 <strong style={{ color: 'var(--text-primary)' }}>{diag.cacheStats.uncachedCount}</strong> 个</span>
                </>}
              </div>
            </div>
          </Col>
          <Col xs={24} md={12}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 12 }}>压缩覆盖率</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <Progress
                type="circle"
                percent={Number.isFinite(diag.compressionStats.compressionRate) ? diag.compressionStats.compressionRate : 0}
                size={80}
                strokeColor={diag.compressionStats.compressionRate > 50 ? CHART_COLORS.semantic.success : CHART_COLORS.semantic.warning}
                railColor="var(--bg-base)"
                format={p => <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>{Number.isFinite(diag.compressionStats.compressionRate) ? `${p}%` : '无可用数据'}</span>}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span>覆盖 {diag.compressionStats.validCount}/{diag.compressionStats.totalCount}</span>
                {diag.compressionStats.validCount > 0 && <>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>已压缩 <strong style={{ color: 'var(--text-primary)' }}>{diag.compressionStats.compressedCount}</strong> 个</span>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>未压缩 <strong style={{ color: 'var(--text-primary)' }}>{diag.compressionStats.uncompressedCount}</strong> 个</span>
                </>}
              </div>
            </div>
          </Col>
        </Row>

        {/* 未压缩大资源 */}
        {diag.uncompressedLargeResources.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#f87171', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              <WarningOutlined />
              未压缩大资源 Top {Math.min(diag.uncompressedLargeResources.length, 5)}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {diag.uncompressedLargeResources.slice(0, 5).map(r => (
                <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', background: 'var(--bg-surface)', borderRadius: 6 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: categoryStyle(r.category).color, flexShrink: 0 }} />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.url}>{r.name}</span>
                  <Tag color="warning" style={{ fontSize: 11 }}>{formatBytes(r.size)}</Tag>
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>

      {/* 8. 安全与协议 */}
      <Card
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
        styles={{ body: { padding: '16px 20px' } }}
      >
        <SectionTitle icon={<SafetyOutlined />} title="安全与协议" />
        <Row gutter={[16, 16]}>
          <Col flex="1 1 140px">
            <div role="group" aria-label="HTTPS 请求指标" style={{ textAlign: 'center', padding: '14px 10px', background: 'var(--bg-surface)', borderRadius: 10 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: diag.securityStats.httpsCount === diag.totalRequests ? CHART_COLORS.semantic.success : CHART_COLORS.semantic.warning }}>
                {diag.securityStats.httpsCount}
                <span style={{ fontSize: 13, color: 'var(--text-muted)', marginLeft: 4 }}>/{diag.totalRequests}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>HTTPS 请求</div>
            </div>
          </Col>
          <Col flex="1 1 140px">
            <div role="group" aria-label="HTTP/2 + HTTP/3 指标" style={{ textAlign: 'center', padding: '14px 10px', background: 'var(--bg-surface)', borderRadius: 10 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: CHART_COLORS.phases.connect }}>{diag.securityStats.protocolValidCount > 0 ? diag.securityStats.h2Count + diag.securityStats.h3Count : '无可用数据'}</div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>HTTP/2 + HTTP/3</div>
              <div>协议覆盖 {diag.securityStats.protocolValidCount}/{diag.totalRequests}</div>
            </div>
          </Col>
          <Col flex="1 1 140px">
            <div role="group" aria-label="混合内容指标" style={{ textAlign: 'center', padding: '14px 10px', background: 'var(--bg-surface)', borderRadius: 10 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: diag.securityStats.mixedContentCount > 0 ? CHART_COLORS.semantic.error : CHART_COLORS.semantic.success }}>
                {diag.securityStats.mixedContentCount}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>混合内容</div>
            </div>
          </Col>
          <Col flex="1 1 140px">
            <div role="group" aria-label="缺失安全头指标" style={{ textAlign: 'center', padding: '14px 10px', background: 'var(--bg-surface)', borderRadius: 10 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: diag.securityStats.missingSecurityHeaders.length > 0 ? CHART_COLORS.semantic.warning : CHART_COLORS.semantic.success }}>
                {diag.securityStats.securityHeaderValidCount > 0 ? diag.securityStats.missingSecurityHeaders.length : '无可用数据'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>缺失安全头</div>
              <div>目标响应头覆盖 {diag.securityStats.securityHeaderValidCount}/{diag.securityStats.securityHeaderTotalCount}</div>
            </div>
          </Col>
        </Row>
        {diag.securityStats.missingSecurityHeaders.length > 0 && (
          <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-muted)' }}>
            缺失：{diag.securityStats.missingSecurityHeaders.join('、')}
          </div>
        )}
      </Card>

      {/* 9. 问题归因 */}
      {diag.attributions.length > 0 && (
        <Card
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
          styles={{ body: { padding: '16px 20px' } }}
        >
          <SectionTitle icon={<ThunderboltOutlined />} title="问题归因" />
          <Collapse
            ghost
            bordered={false}
            activeKey={expandedAttributions}
            onChange={keys => setExpandedAttributions(keys as string[])}
            style={{ background: 'transparent' }}
          >
            {diag.attributions.map((attr, i) => {
              const color = attributionColor(attr.type);
              const severityColor = statusToColor(attr.severity);
              return (
                <Collapse.Panel
                  key={`attr-${i}`}
                  header={
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ color, fontSize: 14 }}>{attributionIcon(attr.type)}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{attr.title}</span>
                      <Tag color={severityColor} style={{ fontSize: 11, marginLeft: 'auto' }}>
                        {attr.type.toUpperCase()} · P{attr.priority}
                      </Tag>
                    </div>
                  }
                  style={{
                    marginBottom: 8,
                    background: 'var(--bg-surface)',
                    borderRadius: 8,
                    border: `1px solid ${severityColor}20`,
                    padding: '4px 12px',
                  }}
                >
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6, padding: '4px 0' }}>
                    <div style={{ marginBottom: 6 }}>{attr.description}</div>
                    {attr.evidence.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {attr.evidence.map((e, idx) => (
                          <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                            <ArrowRightOutlined style={{ color: 'var(--text-muted)', fontSize: 10 }} />
                            <span style={{ color: 'var(--text-muted)' }}>{e}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </Collapse.Panel>
              );
            })}
          </Collapse>
        </Card>
      )}

      {/* 10. 修复建议 */}
      {diag.suggestions.length > 0 && (
        <Card
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
          styles={{ body: { padding: '16px 20px' } }}
        >
          <SectionTitle icon={<MedicineBoxOutlined />} title="修复建议" />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {diag.suggestions.map((s, i) => {
              const color = s.priority === 0 ? '#f87171' : s.priority === 1 ? '#fbbf24' : '#4a9eff';
              return (
                <div
                  key={i}
                  style={{
                    padding: '12px 14px',
                    background: 'var(--bg-surface)',
                    borderRadius: 8,
                    borderLeft: `3px solid ${color}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Badge color={color} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{s.title}</span>
                    <Tag color={color} style={{ fontSize: 11, marginLeft: 'auto' }}>P{s.priority}</Tag>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5, paddingLeft: 16 }}>
                    {s.detail}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {/* 无可归因问题时的兜底提示 */}
      {diag.attributions.length === 0 && diag.suggestions.length === 0 && (
        <Card
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
          styles={{ body: { padding: '24px 20px', textAlign: 'center' } }}
        >
          <CheckCircleOutlined style={{ fontSize: 32, color: CHART_COLORS.semantic.success, marginBottom: 10 }} />
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>当前证据未形成修复建议</div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{diag.findings.join('；')}</div>
        </Card>
      )}
    </div>
  );
};

export default HarSummaryDiagnosis;
