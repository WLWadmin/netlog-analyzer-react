import { useState, useMemo, useRef, useEffect, useLayoutEffect } from 'react';
import { Alert, Card, Table, Tag, Input, Tooltip as AntTooltip, Descriptions, Select, Button } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { SearchOutlined, ClockCircleOutlined, SwapOutlined, FilterOutlined, CloseOutlined } from '@ant-design/icons';
import { AnalysisResult, PhaseInfo, URLRequest, formatDuration, truncateUrl } from '../../parsers/netlog/parser';
import { SLOW_REQUEST_MS, NETLOG_WATERFALL_INITIAL_COUNT, NETLOG_WATERFALL_LOAD_STEP } from '../../constants/analysisThresholds';
import { useKeyboardNavigation } from '../../hooks/useKeyboardNavigation';
import { useLoadMore } from '../../hooks/useLoadMore';
import { StatusTag } from '../../components/shared/StatusTag';
import { CHART_COLORS } from '../../constants/chartColors';
import { useNavigation } from '../../contexts/NavigationContext';
import { useFileViewState, useFileViewPosition } from '../../contexts/useFileViewState';
import { getFileIdentity, sameFileIdentity } from '../../contexts/fileIdentity';
import { formatNetlogWallTime } from '../../utils/netlogTime';
import { describeRequestOutcome } from '../../parsers/netlog/requestOutcome';
import { getNetErrorDescription } from '../../parsers/netlog/constants';
import { classifyNetError } from '../../parsers/netlog/errorClassifier';
import { resolveNetlogRequestTarget } from './netlogRequestNavigation';
import ResponsiveRequestDetail from '../shared/ResponsiveRequestDetail';

interface NetLogRequestListProps {
  result: AnalysisResult;
}

const PHASE_NAMES: Record<string, string> = {
  dns: 'DNS',
  connect: '连接',
  ssl: 'SSL',
  send: '发送',
  wait: '等待',
  download: '下载',
};

const PHASE_COLORS: Record<string, string> = CHART_COLORS.phases;

function buildRequestVisualKey(req: URLRequest, index?: number) {
  return `${req.id}-${req.startTime}-${req.endTime || req.startTime + (req.duration || 0)}-${index ?? 0}`;
}

function hasRecordedDuration(req: URLRequest): req is URLRequest & { duration: number } {
  return typeof req.duration === 'number'
    && Number.isFinite(req.duration)
    && req.duration >= 0;
}

function getRecordedPhases(req: URLRequest) {
  const phases: [string, PhaseInfo | undefined][] = Object.entries(req.timeline);
  return phases.filter((entry): entry is [string, PhaseInfo] => {
    const [, phase] = entry;
    return !!phase && Number.isFinite(phase.start) && Number.isFinite(phase.end) && phase.end >= phase.start;
  });
}

function getRecordedRequestEnd(req: URLRequest) {
  if (!hasRecordedDuration(req) || !Number.isFinite(req.startTime)) return undefined;
  const end = req.startTime + req.duration;
  return Number.isFinite(end) ? end : undefined;
}

const NetLogRequestList: React.FC<NetLogRequestListProps> = ({ result }) => {
  const [selectedRequestId, setSelectedRequestId] = useState<number | null>(null);
  const [searchKeyword, setSearchKeyword] = useFileViewState(result, 'netlog-requests', 'keyword', '');
  const [hoveredReq, setHoveredReq] = useState<number | null>(null);
  const [detailReq, setDetailReq] = useState<URLRequest | null>(null);
  const waterfallRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const detailTriggerRef = useRef<HTMLElement | null>(null);
  const waterfallRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // 多维筛选状态
  const [statusFilter, setStatusFilter] = useFileViewState(result, 'netlog-requests', 'status', 'all');
  const [hostFilter, setHostFilter] = useFileViewState(result, 'netlog-requests', 'host', 'all');
  const [errorCodeFilter, setErrorCodeFilter] = useFileViewState(result, 'netlog-requests', 'error', 'all');
  const [protocolFilter, setProtocolFilter] = useFileViewState(result, 'netlog-requests', 'protocol', 'all');
  const [slowOnly, setSlowOnly] = useFileViewState(result, 'netlog-requests', 'slow', false);
  const [durationSort, setDurationSort] = useFileViewState<'ascend' | 'descend' | null>(result, 'netlog-requests', 'sort', null);
  const [highlightIds, setHighlightIds] = useState<Set<number>>(new Set());
  const [navigationError, setNavigationError] = useState<number | null>(null);
  const { intent, consumeIntent, navigateTo } = useNavigation();
  useFileViewPosition(result, 'netlog-requests', viewRef);

  useLayoutEffect(() => {
    setSelectedRequestId(null);
    setDetailReq(null);
    detailTriggerRef.current = null;
    waterfallRowRefs.current.clear();
    setHighlightIds(new Set());
    setNavigationError(null);
  }, [result]);

  useEffect(() => {
    if (!detailReq) return;
    detailTriggerRef.current = waterfallRowRefs.current.get(detailReq.id) ?? waterfallRef.current;
  }, [detailReq]);

  // 消费导航意图，自动应用搜索/筛选 + 高亮
  useEffect(() => {
    if (!intent || intent.tab !== 'requests' || (intent.fileType && intent.fileType !== 'netlog')) return;
    if (intent.targetFile && !sameFileIdentity(intent.targetFile, getFileIdentity(result))) return;
    if (intent.restoring) {
      // Explicit request→events return targets also reopen the original detail,
      // without overwriting the restored source filters or sort.
      const target = resolveNetlogRequestTarget(result.urlRequests, intent);
      if (target.status === 'found') {
        setSelectedRequestId(target.requestId);
        setDetailReq(target.request);
      } else if (target.status === 'missing') setNavigationError(target.requestId);
      consumeIntent(intent.id);
      return;
    }
    const filters = intent.filters;
    const highlight = intent.highlight;

    setSearchKeyword("");
    setStatusFilter('all');
    setHostFilter('all');
    setErrorCodeFilter('all');
    setProtocolFilter('all');
    setSlowOnly(false);
    setSelectedRequestId(null);
    setDetailReq(null);
    setHighlightIds(new Set());
    setNavigationError(null);

    const target = resolveNetlogRequestTarget(result.urlRequests, intent);
    if (target.status === 'found') {
      setSelectedRequestId(target.requestId);
      setDetailReq(target.request);
      setHighlightIds(new Set([target.requestId]));
      consumeIntent(intent.id);
      return;
    }
    if (target.status === 'missing') {
      setNavigationError(target.requestId);
      consumeIntent(intent.id);
      return;
    }

    if (filters?.keyword) setSearchKeyword(filters.keyword);
    if (filters?.host) setHostFilter(filters.host);
    if (filters?.status) setStatusFilter(filters.status);
    if (filters?.errorCode) {
      setErrorCodeFilter(filters.errorCode);
      setStatusFilter('error');
    } else if (filters?.errorOnly) {
      setStatusFilter('error');
    }
    if (filters?.protocol) setProtocolFilter(filters.protocol);

    // 应用高亮
    if (highlight?.requestIds && highlight.requestIds.length > 0) {
      setHighlightIds(new Set(highlight.requestIds));
    }

    consumeIntent(intent.id);
  }, [intent, consumeIntent, result, setSearchKeyword, setStatusFilter, setHostFilter, setErrorCodeFilter, setProtocolFilter, setSlowOnly]);

  // 按开始时间排序的请求列表（预计算 host 避免重复 new URL()）
  const sortedRequests = useMemo(() => {
    return [...result.urlRequests].sort((a, b) => a.startTime - b.startTime).map((r, index) => {
      let host = '';
      try { host = new URL(r.url).host; } catch { /* ignore */ }
      return { ...r, host, visualKey: buildRequestVisualKey(r, index) };
    });
  }, [result.urlRequests]);

  // 提取所有 host 选项
  const hosts = useMemo(() => {
    const set = new Set<string>();
    for (const r of sortedRequests) {
      if (r.host) set.add(r.host);
    }
    return ['all', ...Array.from(set).sort()];
  }, [sortedRequests]);

  // 提取所有错误码选项
  const errorCodes = useMemo(() => {
    const set = new Set<string>();
    for (const r of sortedRequests) {
      if (r.error !== undefined) set.add(r.error.toString());
      if (r.errorDesc) set.add(r.errorDesc);
    }
    return ['all', ...Array.from(set).sort()];
  }, [sortedRequests]);
  // 提取所有协议选项（基于解析结果）
  const protocolOptions = useMemo(() => {
    const protocols = new Set(sortedRequests.map(r => r.protocol).filter(Boolean));
    return ['all', ...Array.from(protocols).sort()];
  }, [sortedRequests]);

  // 搜索 + 多维筛选过滤
  const filteredRequests = useMemo(() => {
    let list = sortedRequests;

    // 关键词搜索
    if (searchKeyword.trim()) {
      const kw = searchKeyword.trim().toLowerCase();
      list = list.filter(r => {
        const searchText = [
          r.url || '',
          r.method || '',
          r.statusCode?.toString() || '',
          r.errorDesc || '',
          r.protocol || '',
          r.status || '',
          r.host || '',
          r.timeline.dns ? 'dns' : '',
          r.timeline.ssl ? 'ssl tls https' : '',
          r.timeline.connect ? 'connect tcp socket' : '',
        ].join(' ').toLowerCase();
        return searchText.includes(kw);
      });
    }

    // 状态筛选
    if (statusFilter !== 'all') {
      list = list.filter(r => {
        if (statusFilter === 'success') return r.outcome?.state === 'succeeded';
        if (statusFilter === 'error') return !!r.error || r.status === 'error';
        if (statusFilter === 'failed') return r.outcome?.state === 'failed';
        if (statusFilter === 'cancelled') return r.outcome?.state === 'cancelled';
        if (statusFilter === 'unknown') return !r.outcome || ['incomplete', 'unknown'].includes(r.outcome.state);
        return true;
      });
    }

    // Host 筛选
    if (hostFilter !== 'all') {
      list = list.filter(r => r.host === hostFilter);
    }

    // 错误码筛选
    if (errorCodeFilter !== 'all') {
      list = list.filter(r =>
        r.error?.toString() === errorCodeFilter || r.errorDesc === errorCodeFilter
      );
    }

    // 协议筛选（基于解析结果）
    if (protocolFilter !== 'all') {
      list = list.filter(r => r.protocol === protocolFilter);
    }

    // 慢请求筛选
    if (slowOnly) {
      list = list.filter(r => (r.duration || 0) > SLOW_REQUEST_MS);
    }

    return list;
  }, [sortedRequests, searchKeyword, statusFilter, hostFilter, errorCodeFilter, protocolFilter, slowOnly]);

  useLayoutEffect(() => {
    const requestIds = new Set(filteredRequests.map(request => request.id));
    if (selectedRequestId !== null && !requestIds.has(selectedRequestId)) {
      setSelectedRequestId(null);
    }
    if (detailReq && !requestIds.has(detailReq.id)) {
      setDetailReq(null);
    }
  }, [detailReq, filteredRequests, selectedRequestId]);

  const waterfall = useMemo(() => {
    const timed: URLRequest[] = [];
    const untimed: URLRequest[] = [];
    let min = Infinity;
    let max = -Infinity;

    for (const request of filteredRequests) {
      const end = getRecordedRequestEnd(request);
      const phases = getRecordedPhases(request);
      if (end === undefined && phases.length === 0) {
        untimed.push(request);
        continue;
      }
      timed.push(request);
      if (end !== undefined) {
        min = Math.min(min, request.startTime);
        max = Math.max(max, end);
      }
      for (const [, phase] of phases) {
        min = Math.min(min, phase.start);
        max = Math.max(max, phase.end);
      }
    }
    return { requests: timed.concat(untimed), min, span: timed.length ? max - min : 0 };
  }, [filteredRequests]);

  // 瀑布流分页加载（筛选条件变化时自动重置）
  const {
    visibleItems: visibleWaterfallRequests,
    hasMore: hasMoreWaterfall,
    loadMore: loadMoreWaterfall,
    remainingCount: waterfallRemaining,
  } = useLoadMore<URLRequest>({
    items: waterfall.requests,
    initialCount: NETLOG_WATERFALL_INITIAL_COUNT,
    step: NETLOG_WATERFALL_LOAD_STEP,
    resetDeps: [searchKeyword, statusFilter, hostFilter, errorCodeFilter, protocolFilter, slowOnly],
  });
  const visibleSelectedRequestId = selectedRequestId !== null
    && visibleWaterfallRequests.some(request => request.id === selectedRequestId)
    ? selectedRequestId
    : null;

  // 键盘导航
  useKeyboardNavigation<URLRequest>({
    items: waterfall.requests,
    onSelect: item => setSelectedRequestId(item.id),
    onOpen: item => {
      detailTriggerRef.current = waterfallRowRefs.current.get(item.id) ?? waterfallRef.current;
      setSelectedRequestId(item.id);
      setDetailReq(item);
    },
    onClose: () => setDetailReq(null),
    enabled: !detailReq,
  });

  const hasActiveFilters = !!searchKeyword.trim()
    || statusFilter !== 'all'
    || hostFilter !== 'all'
    || errorCodeFilter !== 'all'
    || protocolFilter !== 'all'
    || slowOnly;

  const activeFilterCount = [
    !!searchKeyword.trim(),
    statusFilter !== 'all',
    hostFilter !== 'all',
    errorCodeFilter !== 'all',
    protocolFilter !== 'all',
    slowOnly,
  ].filter(Boolean).length;

  const resetFilters = () => {
    setSearchKeyword('');
    setStatusFilter('all');
    setHostFilter('all');
    setErrorCodeFilter('all');
    setProtocolFilter('all');
    setSlowOnly(false);
    setSelectedRequestId(null);
    setDetailReq(null);
    setHighlightIds(new Set());
  };

  // 列表列定义
  const columns: ColumnsType<URLRequest> = [
    {
      title: '序号',
      key: 'index',
      width: 60,
      render: (_: unknown, __: URLRequest, idx: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', fontSize: 12 }}>
          {idx + 1}
        </span>
      ),
    },
    {
      title: 'URL',
      dataIndex: 'url',
      key: 'url',
      ellipsis: true,
      render: (url: string) => (
        <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--accent-blue)', fontSize: 12 }} title={url}>
          {url || '-'}
        </span>
      ),
    },
    {
      title: '方法',
      dataIndex: 'method',
      key: 'method',
      width: 86,
      render: (m: string) => (
        <Tag color="blue" className="netlog-request-method-tag" style={{ fontSize: 11, fontWeight: 600, border: 'none' }}>
          {m || 'GET'}
        </Tag>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 150,
      render: (_s: string, r: URLRequest) => (
        <StatusTag status={r.outcome?.state === 'failed' ? 'error' : r.outcome?.state === 'succeeded' ? 'success' : 'default'} className="netlog-request-status-tag">
          {describeRequestOutcome(r).label}
        </StatusTag>
      ),
    },
    {
      title: '耗时',
      dataIndex: 'duration',
      key: 'duration',
      width: 100,
      align: 'right',
      sorter: (a, b) => (a.duration || 0) - (b.duration || 0),
      sortOrder: durationSort,
      render: (d: number, r: URLRequest) => {
        const isSlow = (d || 0) > SLOW_REQUEST_MS;
        return (
          <span style={{
            fontFamily: 'var(--font-mono)',
            color: r.error ? '#f87171' : isSlow ? '#fb923c' : 'var(--text-secondary)',
            fontWeight: isSlow || r.error ? 600 : 400,
            fontSize: 13,
          }}>
            {formatDuration(d || 0)}
          </span>
        );
      },
    },
    {
      title: '开始时间',
      dataIndex: 'startTime',
      key: 'startTime',
      width: 190,
      render: (t: number) => (
        <span title={`${t.toFixed(0)}ms`} style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', fontSize: 12 }}>
          {formatNetlogWallTime(t, result.timeTickOffset)}
        </span>
      ),
    },
    {
      title: '错误信息',
      dataIndex: 'errorDesc',
      key: 'error',
      width: 200,
      ellipsis: true,
      render: (desc: string, r: URLRequest) => {
        if (!r.error && !desc) return <span style={{ color: 'var(--text-muted)' }}>-</span>;
        return (
          <span style={{ color: '#f87171', fontSize: 12 }} title={desc || String(r.error)}>
            {desc || String(r.error)}
          </span>
        );
      },
    },
  ];

  const plotSpan = waterfall.span || 1;
  const tickStep = waterfall.span / 6;
  const tickDecimals = tickStep > 0 && tickStep < 1 ? Math.min(20, Math.ceil(-Math.log10(tickStep))) : 0;
  const timeTicks = tickStep > 0 ? Array.from({ length: 7 }, (_, i) => i * tickStep) : [];
  const formatTimeAxis = (ms: number) => ms >= 1000
    ? `${(ms / 1000).toFixed(tickStep >= 100 ? 1 : 3)}s`
    : `${ms.toFixed(tickDecimals)}ms`;

  if (sortedRequests.length === 0) {
    return (
      <div style={{ textAlign: 'center', padding: '48px 24px' }}>
        <SwapOutlined style={{ fontSize: 40, color: 'var(--text-disabled)', display: 'block', marginBottom: 12 }} />
        <div style={{ fontSize: 14, color: 'var(--text-muted)', marginBottom: 4 }}>暂无URL请求数据</div>
        <div style={{ fontSize: 12, color: 'var(--text-disabled)' }}>上传包含URL请求的NetLog文件后即可查看请求详情</div>
      </div>
    );
  }

  return (
    <div ref={viewRef} className={`request-detail-layout ${detailReq ? 'request-detail-layout--open' : ''}`}>
      <div className="request-detail-layout__master" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* 瀑布流图表区域 */}
      <Card
        className="netlog-request-waterfall-card"
        title="请求耗时瀑布流"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
      >
        <p style={{ color: 'var(--text-muted)', fontSize: 12, margin: '0 0 12px' }}>
          可绘制的请求按开始时间显示，其余列在后面。彩条标记已知阶段，阶段可能重叠。
        </p>
        <div
          className="netlog-request-waterfall"
          ref={waterfallRef}
          tabIndex={-1}
          aria-label="NetLog 请求瀑布列表"
          style={{
            width: '100%',
            height: Math.min(filteredRequests.length * 24 + 80, 600),
            overflow: 'auto',
            fontSize: 12,
          }}
        >
          {/* 表头：时间轴 */}
          <div className="netlog-request-waterfall-axis" style={{ display: 'flex', position: 'sticky', top: 0, zIndex: 10, background: 'var(--bg-elevated)', borderBottom: '1px solid var(--border-color)', paddingBottom: 4, paddingLeft: 3, paddingRight: 70 }}>
            <div className="netlog-request-waterfall-axis-label" style={{ width: 260, flexShrink: 0, paddingLeft: 8, fontWeight: 600, color: 'var(--text-secondary)' }}>URL</div>
            <div style={{ flex: 1, position: 'relative', height: 24 }}>
              {timeTicks.map((t, i) => (
                <div
                  className="netlog-request-waterfall-tick"
                  key={`tick-${i}-${t.toFixed(2)}`}
                  style={{
                    position: 'absolute',
                    left: `${(i / 6) * 100}%`,
                    top: 0,
                    transform: 'translateX(-50%)',
                    color: 'var(--text-muted)',
                    fontSize: 10,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {formatTimeAxis(t)}
                </div>
              ))}
            </div>
          </div>

          {/* 请求行 */}
          {visibleWaterfallRequests.map((req, idx) => {
            const requestEnd = getRecordedRequestEnd(req);
            const phases = getRecordedPhases(req);
            const left = requestEnd !== undefined
              ? ((req.startTime - waterfall.min) / plotSpan) * 100
              : 0;
            const width = requestEnd !== undefined
              ? ((requestEnd - req.startTime) / plotSpan) * 100
              : 0;
            const isError = req.error || req.status === 'error';
            const isSlow = requestEnd !== undefined && (req.duration ?? 0) > SLOW_REQUEST_MS;
            const isHighlighted = highlightIds.has(req.id);
            const rowBg = isHighlighted
              ? 'rgba(245, 158, 11, 0.2)'
              : hoveredReq === idx
                ? 'rgba(74, 158, 255, 0.06)'
                : selectedRequestId === req.id
                  ? 'rgba(74, 158, 255, 0.1)'
                  : 'transparent';

            return (
              <div
                className="netlog-request-waterfall-row"
                key={buildRequestVisualKey(req, idx)}
                ref={element => {
                  if (element) waterfallRowRefs.current.set(req.id, element);
                  else waterfallRowRefs.current.delete(req.id);
                }}
                role="button"
                tabIndex={visibleSelectedRequestId === req.id || (visibleSelectedRequestId === null && idx === 0) ? 0 : -1}
                aria-label={`打开请求 #${req.id} 详情`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  height: 22,
                  cursor: 'pointer',
                  background: rowBg,
                  transition: 'background 0.15s',
                  borderLeft: isHighlighted ? '3px solid #f59e0b' : '3px solid transparent',
                }}
                onClick={event => {
                  detailTriggerRef.current = event.currentTarget;
                  setSelectedRequestId(req.id);
                  setDetailReq(req);
                }}
                onKeyDown={event => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  event.stopPropagation();
                  detailTriggerRef.current = event.currentTarget;
                  setSelectedRequestId(req.id);
                  setDetailReq(req);
                }}
                onFocus={() => setSelectedRequestId(req.id)}
                onMouseEnter={() => setHoveredReq(idx)}
                onMouseLeave={() => setHoveredReq(null)}
              >
                {/* URL 名称 */}
                <div
                  className="netlog-request-waterfall-url"
                  style={{
                    width: 260,
                    flexShrink: 0,
                    paddingLeft: 8,
                    whiteSpace: 'nowrap',
                    color: isError ? '#f87171' : 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                  title={req.url}
                >
                  {req.url ? truncateUrl(req.url, 32) : `请求-${req.id}`}
                </div>

                {/* 时间轴条形 */}
                <div style={{ flex: 1, position: 'relative', height: 16 }}>
                  {/* 总生命周期背景条 */}
                  {requestEnd !== undefined ? (
                    <div
                      style={{
                        position: 'absolute',
                        left: `${left}%`,
                        width: `${Math.max(0.3, width)}%`,
                        height: '100%',
                        background: isError ? 'rgba(248, 113, 113, 0.15)' : isSlow ? 'rgba(251, 146, 60, 0.15)' : 'rgba(74, 158, 255, 0.12)',
                        borderRadius: 2,
                        border: `1px solid ${isError ? 'rgba(248, 113, 113, 0.4)' : isSlow ? 'rgba(251, 146, 60, 0.4)' : 'rgba(74, 158, 255, 0.3)'}`,
                      }}
                    />
                  ) : phases.length === 0 && (
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                      无可绘制时间
                    </span>
                  )}
                  {/* 各阶段分解 */}
                  {phases.map(([phase, info]) => {
                    const pLeft = ((info.start - waterfall.min) / plotSpan) * 100;
                    const pWidth = ((info.end - info.start) / plotSpan) * 100;
                    return (
                      <AntTooltip
                        key={phase}
                        title={`${PHASE_NAMES[phase]}: ${formatDuration(info.duration)}`}
                      >
                        <div
                          className="netlog-request-waterfall-phase"
                          style={{
                            position: 'absolute',
                            left: `${pLeft}%`,
                            width: `${Math.max(0.2, pWidth)}%`,
                            height: '100%',
                            background: PHASE_COLORS[phase],
                            borderRadius: 1,
                            minWidth: 2,
                          }}
                        />
                      </AntTooltip>
                    );
                  })}
                </div>

                {/* 耗时文本 */}
                <div
                  className="netlog-request-waterfall-duration"
                  style={{
                    width: 70,
                    textAlign: 'right',
                    paddingRight: 8,
                    flexShrink: 0,
                    fontFamily: 'var(--font-mono)',
                    color: isError ? '#f87171' : isSlow ? '#fb923c' : 'var(--text-muted)',
                    fontWeight: isError || isSlow ? 600 : 400,
                  }}
                >
                  {requestEnd !== undefined && hasRecordedDuration(req) ? formatDuration(req.duration) : '总耗时未知'}
                </div>
              </div>
            );
          })}
                {hasMoreWaterfall && (
                  <div style={{ textAlign: 'center', padding: '12px 0' }}>
                    <Button onClick={loadMoreWaterfall}>
                      加载更多 ({waterfallRemaining} 条剩余)
                    </Button>
                  </div>
                )}
        </div>

        {/* 图例 */}
        <div style={{ display: 'flex', gap: 20, marginTop: 12, justifyContent: 'center', flexWrap: 'wrap' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
            <span style={{ width: 12, height: 12, borderRadius: 2, background: 'rgba(74, 158, 255, 0.15)', border: '1px solid rgba(74, 158, 255, 0.4)' }} />
            正常请求
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
            <span style={{ width: 12, height: 12, borderRadius: 2, background: 'rgba(251, 146, 60, 0.15)', border: '1px solid rgba(251, 146, 60, 0.4)' }} />
            慢请求 (&gt;3s)
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
            <span style={{ width: 12, height: 12, borderRadius: 2, background: 'rgba(248, 113, 113, 0.15)', border: '1px solid rgba(248, 113, 113, 0.4)' }} />
            错误请求
          </span>
          {Object.entries(PHASE_NAMES).map(([key, name]) => (
            <span key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
              <span style={{ width: 12, height: 12, borderRadius: 2, background: PHASE_COLORS[key] }} />
              {name}
            </span>
          ))}
        </div>
      </Card>

      {/* 请求列表 */}
      {navigationError !== null ? (
        <Alert
          type="warning"
          showIcon
          message={`无法定位请求 #${navigationError}`}
          description="该请求不属于当前文件或已随会话切换失效。当前列表未自动选择其他请求。"
          closable
          onClose={() => setNavigationError(null)}
          style={{ marginBottom: 12 }}
        />
      ) : null}
      <Card
        className="netlog-request-table-card"
        title={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
            <span>请求列表（共 {filteredRequests.length} 条{hasActiveFilters ? ` / 总计 ${sortedRequests.length} 条` : ''}，按开始时间排序）</span>
            <Input
              allowClear
              aria-label="搜索 NetLog 请求"
              placeholder="搜索 URL、方法、状态码、错误..."
              prefix={<SearchOutlined style={{ color: 'var(--text-muted)' }} />}
              value={searchKeyword}
              onChange={e => { setSearchKeyword(e.target.value); setSelectedRequestId(null); }}
              style={{ width: 280 }}
              size="small"
            />
          </div>
        }
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-color)' }}
      >
        {/* 多维筛选栏 */}
        <div style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <FilterOutlined style={{ color: 'var(--accent-blue)', fontSize: 14 }} />
          <Button size="small" onClick={() => navigateTo({
            tab: 'expert', fileType: 'netlog', filters: { errorOnly: true },
            source: '请求错误', reason: '查询全部错误事件，包括未关联到请求的错误',
          })}>全部错误事件（含未关联）</Button>
          <Select
            value={statusFilter}
            onChange={setStatusFilter}
            size="small"
            style={{ width: 110 }}
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'success', label: '成功' },
              { value: 'error', label: '有错误记录' },
              { value: 'failed', label: '最终失败' },
              { value: 'cancelled', label: '已取消' },
              { value: 'unknown', label: '未完成 / 未知' },
            ]}
          />
          <Select
            value={hostFilter}
            onChange={setHostFilter}
            size="small"
            style={{ width: 180 }}
            options={hosts.map(h => ({ value: h, label: h === 'all' ? '全部域名' : h }))}
            showSearch
          />
          <Select
            value={errorCodeFilter}
            onChange={setErrorCodeFilter}
            size="small"
            style={{ width: 160 }}
            options={errorCodes.map(c => ({ value: c, label: c === 'all' ? '全部错误码' : c }))}
            showSearch
          />
          <Select
            value={protocolFilter}
            onChange={setProtocolFilter}
            size="small"
            style={{ width: 120 }}
            options={protocolOptions.map(p => ({
              value: p,
              label: p === 'all' ? '全部协议' : p,
            }))}
          />
          <Button
            size="small"
            type={slowOnly ? 'primary' : 'default'}
            className="compact-filter-button"
            aria-pressed={slowOnly}
            onClick={() => setSlowOnly(!slowOnly)}
          >
            {slowOnly ? '仅慢请求 ✓' : '仅慢请求'}
          </Button>
          {hasActiveFilters && (
            <Tag color="blue" style={{ fontSize: 12, margin: 0 }}>
              已启用 {activeFilterCount} 个筛选
            </Tag>
          )}
          {hasActiveFilters && (
            <Button size="small" icon={<CloseOutlined />} onClick={resetFilters}>
              清空筛选
            </Button>
          )}
        </div>
        <Table<URLRequest>
          columns={columns}
          dataSource={filteredRequests}
          rowKey="visualKey"
          size="small"
          virtual
          scroll={{ x: 900, y: 600 }}
          pagination={false}
          onChange={(_, __, sorter) => setDurationSort(Array.isArray(sorter) ? null : sorter.order ?? null)}
          rowClassName={(record: URLRequest) =>
            selectedRequestId === record.id ? 'har-request-row-selected' : ''
          }
          onRow={(record: URLRequest) => ({
            onClick: () => setSelectedRequestId(record.id),
            style: { cursor: 'pointer' },
          })}
        />
      </Card>

      </div>

      <ResponsiveRequestDetail
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ClockCircleOutlined style={{ color: 'var(--accent-blue)' }} />
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 14 }}>请求耗时详情</span>
          </div>
        }
        open={!!detailReq}
        ariaLabel="请求耗时详情"
        triggerRef={detailTriggerRef}
        fallbackFocusRef={waterfallRef}
        onClose={() => setDetailReq(null)}
      >
        {detailReq && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* URL */}
            <div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>URL</div>
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--accent-blue)', wordBreak: 'break-all' }}>
                {detailReq.url}
              </div>
            </div>

            {/* 总览 */}
            <Descriptions column={2} size="small" bordered={false}>
              <Descriptions.Item label="最终结果" span={2}>
                {describeRequestOutcome(detailReq).label}：{describeRequestOutcome(detailReq).explanation}
              </Descriptions.Item>
              <Descriptions.Item label="终态证据" span={2}>
                {detailReq.outcome?.terminalEventId === undefined ? '未取得明确结束事件' : `event#${detailReq.outcome.terminalEventId} · source#${detailReq.id} · net_error=${detailReq.outcome.terminalCode ?? '缺失'}`}
              </Descriptions.Item>
              {detailReq.outcome?.terminalCode !== undefined && detailReq.outcome.terminalCode < 0 && (
                <Descriptions.Item label="结束码解释" span={2}>
                  {getNetErrorDescription(detailReq.outcome.terminalCode)}；{classifyNetError(detailReq.outcome.terminalCode).catName}类线索，具体原因需结合请求事件和 Source Chain 复核。
                </Descriptions.Item>
              )}
              <Descriptions.Item label="方法">{detailReq.method || 'GET'}</Descriptions.Item>
              <Descriptions.Item label="状态码">{detailReq.statusCode ?? '未记录'}</Descriptions.Item>
              <Descriptions.Item label="请求总生命周期">
                <span style={{ color: (detailReq.duration ?? 0) > SLOW_REQUEST_MS ? 'var(--color-warning)' : 'inherit', fontWeight: 600 }}>
                  {detailReq.duration === undefined ? '未记录' : formatDuration(detailReq.duration)}
                </span>
              </Descriptions.Item>
              <Descriptions.Item label="开始时间">
                <span title={`${detailReq.startTime.toFixed(0)}ms`}>
                  {formatNetlogWallTime(detailReq.startTime, result.timeTickOffset)}
                </span>
              </Descriptions.Item>
            </Descriptions>
            <Button onClick={() => {
              setDetailReq(null);
              navigateTo({
                tab: 'expert',
                fileType: 'netlog',
                filters: { sourceId: String(detailReq.id) },
                source: '请求最终结果',
                reason: '复核请求生命周期、错误与关联 source；共享连接仅为候选证据',
                returnTo: {
                  label: `返回请求 #${detailReq.id}`,
                  tab: 'requests',
                  fileType: 'netlog',
                  filters: { requestId: detailReq.id },
                  highlight: { requestIds: [detailReq.id] },
                },
              });
            }}>追溯 source#{detailReq.id} 的完整事件</Button>

            {/* 内部操作与已知窗口 */}
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 4 }}>内部操作与已知窗口</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
                DNS、连接、TLS、发送来自同 source.id 与同事件类型的严格 BEGIN/END 配对；等待和接收只在相邻边界都存在时展示。阶段可能重叠，不可求和。
              </div>
              {Object.entries(detailReq.timeline).filter(([, info]) => info).length === 0 ? (
                <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>无阶段数据</span>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {Object.entries(detailReq.timeline)
                    .filter(([, info]) => info)
                    .map(([phase, info]: [string, any], phaseIndex) => {
                      const pct = detailReq.duration && detailReq.duration > 0
                        ? (info.duration / detailReq.duration) * 100
                        : null;
                      return (
                        <div key={`${detailReq.id}-${phase}-${phaseIndex}-${info.start}-${info.end}`} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 48, textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {PHASE_NAMES[phase]}
                          </span>
                          <div style={{ flex: 1, height: 10, background: 'var(--bg-base)', borderRadius: 5, overflow: 'hidden' }}>
                            <div
                              style={{
                                width: pct === null ? 0 : `${Math.min(100, pct)}%`,
                                height: '100%',
                                background: PHASE_COLORS[phase],
                                borderRadius: 5,
                              }}
                            />
                          </div>
                          <span style={{ fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-primary)', width: 80, textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {formatDuration(info.duration)}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)', width: 50, textAlign: 'right' }}>
                            {pct === null ? '未知' : `${pct.toFixed(1)}%`}
                          </span>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>

            {/* 错误信息 */}
            {(detailReq.error || detailReq.errorDesc) && (
              <div style={{ padding: 12, background: 'rgba(248, 113, 113, 0.08)', borderRadius: 8, border: '1px solid rgba(248, 113, 113, 0.2)' }}>
                <div style={{ fontSize: 12, color: '#f87171', fontWeight: 600, marginBottom: 4 }}>过程中的错误线索（最终结果见上方）</div>
                <div style={{ fontSize: 12, color: '#f87171', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                  {detailReq.error !== undefined ? getNetErrorDescription(detailReq.error) : detailReq.errorDesc}
                </div>
              </div>
            )}
          </div>
        )}
      </ResponsiveRequestDetail>
    </div>
  );
};

export default NetLogRequestList;
