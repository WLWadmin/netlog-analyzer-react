import { useState, useMemo, useEffect, useLayoutEffect, useRef, useContext, useId } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Table, Input, Tag, Badge, Spin, Button, Tooltip, Select } from 'antd';
import type { ColumnsType, ColumnType, TableRef } from 'antd/es/table';
import { SearchOutlined, CloseOutlined } from '@ant-design/icons';
import {
  HarRequestEntry,
  HarAnalysisResult,
  CATEGORY_LABELS,
  categoryStyle,
  categoryColor,
  filterTagStyle,
  formatBytes,
  formatHarTime,
  getHarResponseStatus,
  getHarRecordedTransferSize,
  statusStyle,
} from '../../harParser';
import { StatusTag } from '../../components/shared/StatusTag';
import HarRequestDetail from './HarRequestDetail';
import CopyText from './CopyText';
import HarWaterfallCell from './HarWaterfallCell';
import { sanitizeHarUrl } from './buildHarRequestCopyText';
import { useNavigation } from '../../contexts/NavigationContext';
import { useFileViewState, useFileViewPosition } from '../../contexts/useFileViewState';
import { getFileIdentity, sameFileIdentity } from '../../contexts/fileIdentity';
import { getHarRequestIssue, type HarRequestIssue } from '../../diagnosis/shared/harRequestIssue';
import { compareHarRequestDurations } from '../../diagnosis/shared/harTimingCompleteness';
import {
  buildHarWaterfallRange,
  getHarWaterfallMarkers,
  sortHarWaterfallEntries,
  filterHarTimelineEntries,
  type HarWaterfallRange,
  type HarWaterfallSortKey,
} from '../../diagnosis/shared/harWaterfall';
import {
  DEFAULT_HAR_REQUEST_FILTER_STATE,
  filterHarRequests,
  getTopHarDomains,
  type HarIssueFilter,
} from './harRequestFilterState';
import type { HarResponseBodySource } from './harResponseBodyGateway';
import ResizableHarHeaderCell from './ResizableHarHeaderCell';
import { fitHarColumnWidths } from './harColumnSizing';
import HarTimelineOverview from './HarTimelineOverview';
import { getHarTimingCompleteness } from '../../diagnosis/shared/harTimingCompleteness';
import ResponsiveRequestDetail from '../shared/ResponsiveRequestDetail';
import { WorkbenchDetailContext } from '../shared/WorkbenchDetail';

const TABLE_COMPONENTS = { header: { cell: ResizableHarHeaderCell } };

export type StatusFilter = 'all' | 'failed' | 'slow';

function recordedStatusColor(entry: HarRequestEntry): string {
  const status = getHarResponseStatus(entry);
  return status === undefined ? 'var(--text-muted)' : statusStyle(status).color;
}

interface HarRequestTableProps {
  result: HarAnalysisResult;
  statusFilter?: StatusFilter;
  onStatusFilterChange?: (f: StatusFilter) => void;
  categoryFilter?: string;
  onCategoryFilterChange?: (c: string) => void;
  bodySource?: HarResponseBodySource;
}

const STATUS_FILTERS: { key: StatusFilter; label: string; color: string; bg: string }[] = [
  { key: 'all', label: '全部状态', color: '#374151', bg: '#e5e7eb' },
  { key: 'failed', label: '失败请求', color: '#b91c1c', bg: '#fee2e2' },
  { key: 'slow', label: '慢请求', color: '#c2410c', bg: '#ffedd5' },
];

const ISSUE_FILTERS: { key: HarIssueFilter; label: string }[] = [
  { key: 'all', label: '全部主问题' },
  { key: 'slow', label: '慢请求' },
  { key: 'ttfb', label: 'Waiting 慢' },
  { key: 'queueing', label: 'Queueing 慢' },
  { key: 'dns', label: 'DNS 慢' },
  { key: 'tls', label: 'TLS 慢' },
  { key: 'status-zero', label: 'status=0' },
  { key: 'net-error', label: 'netError' },
  { key: '5xx', label: '5xx' },
  { key: '4xx', label: '4xx' },
];

type HarColumnKey =
  | 'name'
  | 'requestNumber'
  | 'status'
  | 'issue'
  | 'method'
  | 'path'
  | 'url'
  | 'scheme'
  | 'protocol'
  | 'domain'
  | 'remoteAddress'
  | 'category'
  | 'size'
  | 'resourceSize'
  | 'time'
  | 'waterfall'
  | 'initiator'
  | 'priority'
  | 'connection'
  | 'requestCookieCount'
  | 'setCookieCount'
  | 'cacheSource';

const DEFAULT_COLUMN_KEYS: HarColumnKey[] = ['name', 'status', 'issue', 'protocol', 'domain', 'category', 'size', 'time', 'waterfall'];
const REQUIRED_COLUMN_KEYS: HarColumnKey[] = DEFAULT_COLUMN_KEYS;
const COLUMN_OPTIONS: { key: HarColumnKey; label: string }[] = [
  { key: 'requestNumber', label: 'Request #' },
  { key: 'method', label: 'Method' },
  { key: 'path', label: 'Path' },
  { key: 'url', label: 'URL' },
  { key: 'scheme', label: 'Scheme' },
  { key: 'remoteAddress', label: 'Remote Address' },
  { key: 'initiator', label: 'Initiator' },
  { key: 'priority', label: 'Priority' },
  { key: 'connection', label: 'Connection' },
  { key: 'requestCookieCount', label: 'Request Cookies' },
  { key: 'setCookieCount', label: 'Set-Cookies' },
  { key: 'cacheSource', label: 'Cache Source' },
  { key: 'resourceSize', label: 'Resource Size' },
];

const CACHE_SOURCE_LABELS = {
  disk: '磁盘缓存',
  memory: '内存缓存',
  'service-worker': 'Service Worker',
  prefetch: '预取缓存',
};

function issueStyle(severity: HarRequestIssue['severity']): { color: string; bg: string } {
  switch (severity) {
    case 'critical': return { color: '#b91c1c', bg: '#fee2e2' };
    case 'warning': return { color: '#c2410c', bg: '#ffedd5' };
    case 'info': return { color: '#0e7490', bg: '#cffafe' };
    case 'normal': return { color: '#15803d', bg: '#dcfce7' };
  }
}

function compactHarName(name: string, maxLength = 72): string {
  if (name.length <= maxLength) return name;
  const head = Math.ceil((maxLength - 1) * 0.58);
  const tail = Math.floor((maxLength - 1) * 0.42);
  return `${name.slice(0, head)}…${name.slice(-tail)}`;
}

function safeUrlPart(url: string, part: 'pathname' | 'protocol' | 'originless'): string {
  try {
    const parsed = new URL(url);
    if (part === 'pathname') return parsed.pathname || '/';
    if (part === 'protocol') return parsed.protocol.replace(':', '') || '-';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    if (part === 'protocol') return '-';
    return url.split('?')[0].split('#')[0];
  }
}

const HarRequestTable: React.FC<HarRequestTableProps> = ({ result, statusFilter, onStatusFilterChange, categoryFilter, onCategoryFilterChange, bodySource }) => {
  const [keyword, setKeyword] = useFileViewState(result, 'har-requests', 'keyword', '');
  const [blockedInput, setBlockedInput] = useFileViewState(result, 'har-requests', 'blockedInput', '');
  const [blockedDomains, setBlockedDomains] = useFileViewState<string[]>(result, 'har-requests', 'blockedDomains', []);
  const [innerStatus, setInnerStatus] = useFileViewState<StatusFilter>(result, 'har-requests', 'status', 'all');
  const [innerCategory, setInnerCategory] = useFileViewState(result, 'har-requests', 'category', 'all');
  const [issueFilter, setIssueFilter] = useFileViewState<HarIssueFilter>(result, 'har-requests', 'issue', 'all');
  const [methodFilter, setMethodFilter] = useFileViewState<'all' | 'GET' | 'POST' | 'OPTIONS' | 'other'>(result, 'har-requests', 'method', 'all');
  const [domainFilter, setDomainFilter] = useFileViewState(result, 'har-requests', 'domain', 'all');
  const [hasLogidFilter, setHasLogidFilter] = useFileViewState<'all' | 'yes' | 'no'>(result, 'har-requests', 'logid', 'all');
  const [hasServerTimingFilter, setHasServerTimingFilter] = useFileViewState<'all' | 'yes' | 'no'>(result, 'har-requests', 'serverTiming', 'all');
  const [showMoreFilters, setShowMoreFilters] = useFileViewState(result, 'har-requests', 'moreFilters', false);
  const [visibleColumnKeys, setVisibleColumnKeys] = useFileViewState<HarColumnKey[]>(result, 'har-requests', 'columns', DEFAULT_COLUMN_KEYS);
  const [columnWidths, setColumnWidths] = useFileViewState<Partial<Record<HarColumnKey, number>>>(result, 'har-requests', 'widths', {});
  const tableContainer = useRef<HTMLDivElement>(null);
  const tableRef = useRef<TableRef>(null);
  const [containerWidth, setContainerWidth] = useState(1440);
  const [waterfallSort, setWaterfallSort] = useFileViewState<HarWaterfallSortKey>(result, 'har-requests', 'sort', 'start-time');
  const [tableSort, setTableSort] = useFileViewState<{ key?: React.Key; order?: 'ascend' | 'descend' | null }>(result, 'har-requests', 'tableSort', {});
  const [listMode, setListMode] = useFileViewState<'continuous' | 'paged'>(result, 'har-requests', 'listMode', 'continuous');
  const [page, setPage] = useFileViewState(result, 'har-requests', 'page', 1);
  const [pageSize, setPageSize] = useFileViewState(result, 'har-requests', 'pageSize', 50);
  const [timeSelection, setTimeSelection] = useFileViewState<HarWaterfallRange | null>(result, 'har-requests', 'time', null);
  const [focusedRequestIds, setFocusedRequestIds] = useFileViewState<number[] | undefined>(result, 'har-requests', 'focusedIds', undefined);
  const [selected, setSelected] = useState<HarRequestEntry | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [revealRequestId, setRevealRequestId] = useState<number | null>(null);
  const detailTriggerRef = useRef<HTMLElement | null>(null);
  const pagedFocusRequestId = useRef<number | null>(null);
  useLayoutEffect(() => {
    const requestId = pagedFocusRequestId.current;
    if (requestId === null) return;
    pagedFocusRequestId.current = null;
    const row = tableContainer.current?.querySelector<HTMLElement>(`.ant-table-row[data-row-key="${requestId}"]`);
    if (!row) return;
    detailTriggerRef.current = row;
    row.focus({ preventScroll: true });
  }, [page]);
  const detailSlot = useContext(WorkbenchDetailContext);
  const detailId = useId();
  const setDetailSlotOpen = detailSlot?.setOpen;
  const hasRequestDetail = detailOpen && selected !== null;
  useEffect(() => {
    setDetailSlotOpen?.(detailId, hasRequestDetail);
    return () => setDetailSlotOpen?.(detailId, false);
  }, [detailId, hasRequestDetail, setDetailSlotOpen]);
  const [navigationError, setNavigationError] = useState<number | null>(null);
  const [filtering, setFiltering] = useState(false);
  const [highlightIds, setHighlightIds] = useState<Set<number>>(new Set());
  const { intent, consumeIntent } = useNavigation();
  useFileViewPosition(result, 'har-requests', tableContainer);

  const status: StatusFilter = statusFilter ?? innerStatus;
  const setStatus = (f: StatusFilter) => {
    setInnerStatus(f);
    onStatusFilterChange?.(f);
  };
  const category: string = categoryFilter ?? innerCategory;
  const setCat = (c: string) => {
    setInnerCategory(c);
    onCategoryFilterChange?.(c);
  };

  // 消费导航意图：筛选 + 高亮 + 滚动定位
  useEffect(() => {
    if (!intent || intent.tab !== 'requests' || (intent.fileType && intent.fileType !== 'har')) return;
    if (intent.targetFile && !sameFileIdentity(intent.targetFile, getFileIdentity(result))) return;
    if (intent.restoring) { consumeIntent(intent.id); return; }
    const filters = intent.filters;
    const highlight = intent.highlight;
    const exactRequestId = filters?.requestId ?? (intent.scrollTo?.type === 'request'
      && /^\d+$/.test(String(intent.scrollTo.id)) ? Number(intent.scrollTo.id) : undefined);
    const exactEntry = exactRequestId === undefined
      ? undefined
      : result.entries.find(entry => entry.id === exactRequestId);

    if (exactRequestId !== undefined && !exactEntry) {
      setNavigationError(exactRequestId);
      consumeIntent(intent.id);
      return;
    }

    // 重置筛选
    setKeyword('');
    setBlockedDomains([]);
    setBlockedInput('');
    setInnerStatus('all');
    setInnerCategory('all');
    onStatusFilterChange?.('all');
    onCategoryFilterChange?.('all');
    setIssueFilter('all');
    setMethodFilter('all');
    setDomainFilter('all');
    setHasLogidFilter('all');
    setHasServerTimingFilter('all');
    setFocusedRequestIds(undefined);
    setSelected(null);
    setDetailOpen(false);
    setRevealRequestId(null);
    detailTriggerRef.current = null;
    setNavigationError(null);
    setHighlightIds(new Set());
    setTimeSelection(null);
    setPage(1);

    // 应用筛选
    if (filters?.keyword) setKeyword(filters.keyword);
    if (exactEntry) {
      setFocusedRequestIds([exactEntry.id]);
      setSelected(exactEntry);
      setDetailOpen(true);
      setRevealRequestId(exactEntry.id);
      detailTriggerRef.current = tableContainer.current;
    }
    if (filters?.requestIds?.length) {
      setFocusedRequestIds(filters.requestIds);
    }
    if (filters?.errorOnly) {
      setInnerStatus('failed');
      onStatusFilterChange?.('failed');
    }

    // 应用高亮
    if (highlight?.requestIds && highlight.requestIds.length > 0) {
      setHighlightIds(new Set(highlight.requestIds));
      setFocusedRequestIds(highlight.requestIds);
    }

    consumeIntent(intent.id);
  }, [intent, consumeIntent, result, onStatusFilterChange, onCategoryFilterChange, setKeyword, setBlockedDomains, setBlockedInput, setInnerStatus, setInnerCategory, setIssueFilter, setMethodFilter, setDomainFilter, setHasLogidFilter, setHasServerTimingFilter, setFocusedRequestIds, setTimeSelection, setPage]);

  useLayoutEffect(() => {
    setSelected(null);
    setDetailOpen(false);
    setRevealRequestId(null);
    detailTriggerRef.current = null;
    setNavigationError(null);
  }, [result]);

  // 筛选条件变化时短暂显示 loading，避免用户觉得卡顿
  useEffect(() => {
    setFiltering(true);
    const timer = setTimeout(() => setFiltering(false), 80);
    return () => clearTimeout(timer);
  }, [category, status, issueFilter, methodFilter, domainFilter, hasLogidFilter, hasServerTimingFilter, keyword, blockedDomains, focusedRequestIds]);

  const filterState = useMemo(() => ({
    ...DEFAULT_HAR_REQUEST_FILTER_STATE,
    category: category as any,
    status,
    issue: issueFilter,
    method: methodFilter,
    domain: domainFilter,
    hasLogid: hasLogidFilter,
    hasServerTiming: hasServerTimingFilter,
    keyword,
    blockedDomains,
    requestIds: focusedRequestIds,
  }), [category, status, issueFilter, methodFilter, domainFilter, hasLogidFilter, hasServerTimingFilter, keyword, blockedDomains, focusedRequestIds]);

  const filtered = useMemo(() => {
    return filterHarTimelineEntries(filterHarRequests(result.entries, filterState), timeSelection);
  }, [result.entries, filterState, timeSelection]);

  const overviewEntries = useMemo(() => filterHarRequests(result.entries, filterState), [result.entries, filterState]);

  const sortedFiltered = useMemo(
    () => sortHarWaterfallEntries(filtered, waterfallSort),
    [filtered, waterfallSort],
  );
  const useVirtualScroll = listMode === 'continuous' && sortedFiltered.length > 500;

  useEffect(() => {
    const element = tableContainer.current;
    if (!element) return;
    const body = element.querySelector<HTMLElement>('.ant-table-body, .ant-table-tbody-virtual-holder');
    const measure = () => {
      // Classic desktop scrollbars take real space away from the column budget.
      const scrollbarWidth = body ? Math.max(0, body.offsetWidth - body.clientWidth) : 0;
      const width = element.getBoundingClientRect().width - scrollbarWidth;
      if (width > 0) setContainerWidth(Math.floor(width));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (body) observer.observe(body);
    return () => observer.disconnect();
  }, [useVirtualScroll]);

  const topDomains = useMemo(() => getTopHarDomains(result.entries), [result.entries]);
  const fullWaterfallRange = useMemo(() => buildHarWaterfallRange(result.entries), [result.entries]);
  const waterfallRange = timeSelection ?? fullWaterfallRange;
  const overviewMarkers = useMemo(() => getHarWaterfallMarkers(result.pageMarkers, fullWaterfallRange), [result.pageMarkers, fullWaterfallRange]);
  const waterfallMarkers = useMemo(
    () => getHarWaterfallMarkers(result.pageMarkers, waterfallRange),
    [result.pageMarkers, waterfallRange],
  );

  const issueById = useMemo(() => {
    const map = new Map<number, HarRequestIssue>();
    result.entries.forEach(e => {
      map.set(e.id, getHarRequestIssue(e));
    });
    return map;
  }, [result.entries]);

  const columns: ColumnsType<HarRequestEntry> = [
    {
      title: '#',
      key: 'requestNumber',
      width: 70,
      sorter: (a, b) => a.id - b.id,
      render: (_: unknown, r) => <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{r.id + 1}</span>,
    },
    {
      title: 'Name',
      dataIndex: 'name',
      key: 'name',
      width: 320,
      ellipsis: true,
      sorter: (a, b) => a.name.localeCompare(b.name),
      render: (name: string, r) => {
        const displayName = compactHarName(name || sanitizeHarUrl(r.url));
        return (
          <Tooltip
            title={
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, lineHeight: 1.5, wordBreak: 'break-all' }}>
                {sanitizeHarUrl(r.url)}
              </div>
            }
            placement="topLeft"
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                maxWidth: '100%',
                overflow: 'hidden',
                minWidth: 0,
              }}
            >
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: categoryColor(r.category), flexShrink: 0 }} />
              <span
                style={{
                  display: 'block',
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--accent-blue)',
                  cursor: 'pointer',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                  maxWidth: '100%',
                  flex: '1 1 auto',
                  letterSpacing: -0.15,
                }}
              >
                {displayName}
              </span>
            </div>
          </Tooltip>
        );
      },
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: 80,
      sorter: (a, b) => (getHarResponseStatus(a) ?? -1) - (getHarResponseStatus(b) ?? -1),
      render: (_s: number, r) => {
        const status = getHarResponseStatus(r);
        if (status === undefined) {
          return <Tag style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>未记录</Tag>;
        }
        return (
          <Tooltip title={status === 0 ? `失败${r.netErrorText ? ` ${r.netErrorText}` : ''}` : String(status)}>
            <StatusTag statusCode={status}>
              <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, whiteSpace: 'nowrap' }}>
                {status === 0 ? `失败${r.netErrorText ? ` ${r.netErrorText}` : ''}` : status}
              </span>
            </StatusTag>
          </Tooltip>
        );
      },
    },
    {
      title: '主问题',
      key: 'issue',
      width: 200,
      render: (_: unknown, r) => {
        const issue = issueById.get(r.id) || getHarRequestIssue(r);
        const st = issueStyle(issue.severity);
        return (
          <Tooltip title={issue.detail}>
            <Tag style={{ color: st.color, background: st.bg, border: 'none', fontWeight: 600, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' }}>
              {issue.label}
              {!getHarTimingCompleteness(r).complete && issue.kind !== 'incomplete-timing' ? ' · Timing 不完整' : ''}
            </Tag>
          </Tooltip>
        );
      },
    },
    {
      title: 'Method',
      dataIndex: 'method',
      key: 'method',
      width: 90,
      sorter: (a, b) => a.method.localeCompare(b.method),
      render: (method: string) => (
        <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{method}</span>
      ),
    },
    {
      title: 'Path',
      key: 'path',
      width: 220,
      ellipsis: true,
      sorter: (a, b) => safeUrlPart(a.url, 'pathname').localeCompare(safeUrlPart(b.url, 'pathname')),
      render: (_: unknown, r) => <span title={safeUrlPart(r.url, 'pathname')} style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{safeUrlPart(r.url, 'pathname')}</span>,
    },
    {
      title: 'URL',
      key: 'url',
      width: 260,
      ellipsis: true,
      sorter: (a, b) => sanitizeHarUrl(a.url).localeCompare(sanitizeHarUrl(b.url)),
      render: (_: unknown, r) => <CopyText text={sanitizeHarUrl(r.url)} label="URL（脱敏）" />,
    },
    {
      title: 'Scheme',
      key: 'scheme',
      width: 90,
      sorter: (a, b) => safeUrlPart(a.url, 'protocol').localeCompare(safeUrlPart(b.url, 'protocol')),
      render: (_: unknown, r) => <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{safeUrlPart(r.url, 'protocol')}</span>,
    },
    {
      title: 'Protocol',
      dataIndex: 'protocol',
      key: 'protocol',
      width: 90,
      sorter: (a, b) => a.protocol.localeCompare(b.protocol),
      render: (p: string) => <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{p}</span>,
    },
    {
      title: 'Initiator',
      key: 'initiator',
      width: 210,
      ellipsis: true,
      sorter: (a, b) => (a.initiator?.type || '').localeCompare(b.initiator?.type || ''),
      render: (_: unknown, entry) => {
        if (!entry.initiator) return <span style={{ color: 'var(--text-muted)' }}>-</span>;
        const url = entry.initiator.url ? sanitizeHarUrl(entry.initiator.url) : '';
        const label = [entry.initiator.type, url].filter(Boolean).join(' · ') || '-';
        return <span title={label} style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>{label}</span>;
      },
    },
    {
      title: 'Priority',
      dataIndex: 'priority',
      key: 'priority',
      width: 90,
      sorter: (a, b) => (a.priority || '').localeCompare(b.priority || ''),
      render: (priority?: string) => (
        <span style={{ color: priority ? 'var(--text-secondary)' : 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>{priority || '-'}</span>
      ),
    },
    {
      title: 'Connection',
      key: 'connection',
      width: 110,
      sorter: (a, b) => (a.connectionInfo?.connectionId || a.connectionId || '').localeCompare(b.connectionInfo?.connectionId || b.connectionId || ''),
      render: (_: unknown, entry) => (
        <span style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
          {entry.connectionInfo?.connectionId || entry.connectionId || '-'}
        </span>
      ),
    },
    {
      title: 'Domain',
      dataIndex: 'domain',
      key: 'domain',
      width: 200,
      ellipsis: true,
      sorter: (a, b) => a.domain.localeCompare(b.domain),
      render: (d: string) => (
        <CopyText text={d} label="Domain" mono={false} />
      ),
    },
    {
      title: 'Remote Address',
      dataIndex: 'remoteAddress',
      key: 'remoteAddress',
      width: 170,
      ellipsis: true,
      render: (ip: string) => (
        <CopyText text={ip} label="Remote Address" />
      ),
    },
    {
      title: 'Type',
      dataIndex: 'category',
      key: 'category',
      width: 100,
      sorter: (a, b) => a.category.localeCompare(b.category),
      render: (c: string, r) => {
        const cs = categoryStyle(r.category);
        return (
          <Tooltip title={r.rawType || c}>
            <Tag style={{ color: cs.color, background: cs.bg, border: 'none', fontWeight: 600, whiteSpace: 'nowrap' }}>{r.rawType || c}</Tag>
          </Tooltip>
        );
      },
    },
    {
      title: '大小（传输 / 资源）',
      dataIndex: 'size',
      key: 'size',
      width: 200,
      align: 'right',
      sorter: (a, b) => (getHarRecordedTransferSize(a) ?? -1) - (getHarRecordedTransferSize(b) ?? -1),
      render: (_: unknown, r) => {
        const transferSize = getHarRecordedTransferSize(r);
        const resourceSize = r.sizeInfo?.resourceSize ?? r.contentSize;
        return (
          <div className="har-request-size" title="传输大小 / 响应内容大小；传输大小仅统计明确记录的 _transferSize，不用正文或资源大小推算。未记录显示为 —，排序依据传输大小。">
            <span>
              {transferSize !== undefined ? formatBytes(transferSize) : '—'}
              {' / '}
              {Number.isFinite(resourceSize) && resourceSize >= 0 ? formatBytes(resourceSize) : '—'}
            </span>
            {r.cacheInfo?.source && <small>{CACHE_SOURCE_LABELS[r.cacheInfo.source]}</small>}
          </div>
        );
      },
    },
    {
      title: 'Resource Size',
      key: 'resourceSize',
      width: 120,
      align: 'right',
      sorter: (a, b) => (a.sizeInfo?.resourceSize ?? a.contentSize) - (b.sizeInfo?.resourceSize ?? b.contentSize),
      render: (_: unknown, r) => <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{formatBytes(r.sizeInfo?.resourceSize ?? r.contentSize)}</span>,
    },
    {
      title: 'Req Cookies',
      key: 'requestCookieCount',
      width: 115,
      align: 'right',
      sorter: (a, b) => (a.requestCookies?.length || 0) - (b.requestCookies?.length || 0),
      render: (_: unknown, r) => <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{r.requestCookies?.length ?? '无可用数据'}</span>,
    },
    {
      title: 'Set-Cookies',
      key: 'setCookieCount',
      width: 110,
      align: 'right',
      sorter: (a, b) => (a.responseCookies?.length || 0) - (b.responseCookies?.length || 0),
      render: (_: unknown, r) => <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{r.responseCookies?.length ?? '无可用数据'}</span>,
    },
    {
      title: 'Cache Source',
      key: 'cacheSource',
      width: 120,
      sorter: (a, b) => (a.cacheInfo?.source || '').localeCompare(b.cacheInfo?.source || ''),
      render: (_: unknown, r) => <span style={{ color: r.cacheInfo?.source ? 'var(--text-secondary)' : 'var(--text-muted)' }}>{r.cacheInfo?.source ? CACHE_SOURCE_LABELS[r.cacheInfo.source] : '-'}</span>,
    },
    {
      title: 'Time',
      dataIndex: 'time',
      key: 'time',
      width: 90,
      align: 'right',
      // Ant Design reverses descending results after calling the comparator.
      sorter: (a, b, order) => order === 'descend'
        ? -compareHarRequestDurations(a, b, order)
        : compareHarRequestDurations(a, b),
      render: (t: number, r) => (
        <span style={{ fontFamily: 'var(--font-mono)', color: r.isSlow ? 'var(--accent-orange)' : 'var(--text-secondary)', fontWeight: r.isSlow ? 600 : 400, whiteSpace: 'nowrap' }}>
          {getHarTimingCompleteness(r).totalAvailable ? formatHarTime(t) : '未记录'}
        </span>
      ),
    },
    {
      title: 'Waterfall',
      key: 'waterfall',
      onCell: () => ({ className: 'har-waterfall-cell' }),
      onHeaderCell: () => ({ className: 'har-waterfall-cell' }),
      width: 300,
      render: (_: unknown, r) => (
        <HarWaterfallCell
          entry={r}
          range={waterfallRange}
          markers={waterfallMarkers}
          issue={issueById.get(r.id) || getHarRequestIssue(r)}
        />
      ),
    },
  ];

  const selectedColumns = columns.filter(column => {
    const key = column.key as HarColumnKey | undefined;
    return key ? visibleColumnKeys.includes(key) : true;
  });
  const compactColumnKeys: HarColumnKey[] = ['status', 'issue', 'protocol', 'category', 'time'];
  const compactWidth = 112;
  const hasManualWidths = Object.keys(columnWidths).length > 0;
  const sizes = selectedColumns.map(column => {
    const key = column.key as HarColumnKey;
    const label = typeof column.title === 'string' ? column.title : key;
    return {
      key,
      minimum: compactColumnKeys.includes(key) ? compactWidth : Math.max(key === 'name' || key === 'domain' || key === 'waterfall' ? 140 : 80,
        label.length * 8 + (column.sorter ? 48 : 32)),
      preferred: columnWidths[key] ?? (compactColumnKeys.includes(key) ? compactWidth : typeof column.width === 'number' ? column.width : 120),
      flexible: !hasManualWidths && (key === 'name' || key === 'domain'),
    };
  });
  // Viewing a request must not refit columns as the inspector consumes space.
  // Saved widths remain readable through the table's own horizontal scrollbar.
  const fittedWidths = hasManualWidths
    ? sizes.map(size => Math.max(size.minimum, size.preferred))
    : fitHarColumnWidths(sizes, containerWidth);
  const visibleColumns = selectedColumns.map((column, index) => {
    const key = column.key as HarColumnKey;
    const label = typeof column.title === 'string' ? column.title : key;
    // Reserve room for the label, sorter, and a separate resize target.
    const minimumWidth = sizes[index].minimum;
    const width = fittedWidths[index];
    // Name/Domain carry the spare space; keep compact columns stable when
    // another column grows, including when its immediate neighbour is at minimum.
    const flexibleNeighbour = sizes.findIndex(size => size.key === (key === 'domain' ? 'name' : 'domain'));
    const neighbour = flexibleNeighbour >= 0 && flexibleNeighbour !== index
      ? flexibleNeighbour : index < sizes.length - 1 ? index + 1 : index - 1;
    const maximumWidth = width + fittedWidths[neighbour] - sizes[neighbour].minimum;
    const existingHeaderCell = column.onHeaderCell;
    return {
      ...column,
      width,
      onHeaderCell: (currentColumn: Parameters<NonNullable<ColumnType<HarRequestEntry>['onHeaderCell']>>[0]) => ({
        ...existingHeaderCell?.(currentColumn),
        columnWidth: width,
        minimumWidth,
        maximumWidth,
        columnLabel: label,
        onColumnResize: (nextWidth: number) => {
          const bounded = Math.min(maximumWidth, Math.max(minimumWidth, nextWidth));
          const next: Partial<Record<HarColumnKey, number>> = {};
          sizes.forEach((size, i) => { next[size.key as HarColumnKey] = fittedWidths[i]; });
          next[key] = bounded;
          next[sizes[neighbour].key as HarColumnKey] = fittedWidths[neighbour] + width - bounded;
          setColumnWidths(next);
        },
      }),
    };
  });
  const visibleTableWidth = fittedWidths.reduce((sum, width) => sum + width, 0);
  const openRequestDetail = (record: HarRequestEntry, trigger: HTMLElement) => {
    if (!hasManualWidths) {
      const widths: Partial<Record<HarColumnKey, number>> = {};
      sizes.forEach((size, index) => { widths[size.key] = fittedWidths[index]; });
      setColumnWidths(widths);
    }
    detailTriggerRef.current = trigger;
    setSelected(record);
    setDetailOpen(true);
  };
  // Keyboard traversal must follow the actual column order, including page boundaries.
  const activeSorter = visibleColumns.find(column => column.key === tableSort.key)?.sorter;
  const compareRows = typeof activeSorter === 'function' ? activeSorter
    : typeof activeSorter === 'object' ? activeSorter.compare : undefined;
  const keyboardEntries = compareRows && tableSort.order
    ? [...sortedFiltered].sort((a, b) => compareRows(a, b, tableSort.order || undefined) * (tableSort.order === 'descend' ? -1 : 1))
    : sortedFiltered;
  const currentPageEntries = listMode === 'paged' ? keyboardEntries.slice((page - 1) * pageSize, page * pageSize) : keyboardEntries;
  const visibleSelectedId = selected && currentPageEntries.some(record => record.id === selected.id)
    ? selected.id
    : null;

  useEffect(() => {
    if (revealRequestId === null) return;
    // Wait for the navigation filters to commit before locating the original
    // row in the actual column order. A group can span several pages.
    const index = keyboardEntries.findIndex(entry => entry.id === revealRequestId);
    if (index < 0) return;
    const targetPage = Math.floor(index / pageSize) + 1;
    if (listMode === 'paged' && page !== targetPage) {
      setPage(targetPage);
      return;
    }
    setRevealRequestId(null);
    tableRef.current?.scrollTo({ key: revealRequestId });
  }, [revealRequestId, keyboardEntries, listMode, page, pageSize, setPage]);

  const rowClassName = (record: HarRequestEntry) => {
    const classes: string[] = [];
    if (selected?.id === record.id) classes.push('har-request-row-selected');
    if (highlightIds.has(record.id)) classes.push('har-request-row-highlight');
    return classes.join(' ');
  };

  const hasActiveFilters = category !== 'all'
    || status !== 'all'
    || issueFilter !== 'all'
    || methodFilter !== 'all'
    || domainFilter !== 'all'
    || hasLogidFilter !== 'all'
    || hasServerTimingFilter !== 'all'
    || !!keyword.trim()
    || blockedDomains.length > 0
    || Boolean(focusedRequestIds?.length)
    || Boolean(timeSelection);
  const activeFilterCount = [
    category !== 'all',
    status !== 'all',
    issueFilter !== 'all',
    methodFilter !== 'all',
    domainFilter !== 'all',
    hasLogidFilter !== 'all',
    hasServerTimingFilter !== 'all',
    !!keyword.trim(),
    blockedDomains.length > 0,
    Boolean(focusedRequestIds?.length),
    Boolean(timeSelection),
  ].filter(Boolean).length;

  const activeFilterChips = [
    timeSelection ? { key: 'time', label: `时间：${Math.round(timeSelection.minStart - fullWaterfallRange.minStart)}–${Math.round(timeSelection.maxEnd - fullWaterfallRange.minStart)} ms`, onClose: () => setTimeSelection(null) } : undefined,
    category !== 'all' ? { key: 'category', label: `类型：${CATEGORY_LABELS.find(item => item.key === category)?.label || category}`, onClose: () => setCat('all') } : undefined,
    status !== 'all' ? { key: 'status', label: `状态：${STATUS_FILTERS.find(item => item.key === status)?.label || status}`, onClose: () => setStatus('all') } : undefined,
    issueFilter !== 'all' ? { key: 'issue', label: `主问题：${ISSUE_FILTERS.find(item => item.key === issueFilter)?.label || issueFilter}`, onClose: () => setIssueFilter('all') } : undefined,
    focusedRequestIds?.length ? { key: 'requestIds', label: `相关请求：${focusedRequestIds.length} 条`, onClose: () => { setFocusedRequestIds(undefined); setHighlightIds(new Set()); } } : undefined,
    methodFilter !== 'all' ? { key: 'method', label: `Method：${methodFilter}`, onClose: () => setMethodFilter('all') } : undefined,
    domainFilter !== 'all' ? { key: 'domain', label: `Domain：${domainFilter}`, onClose: () => setDomainFilter('all') } : undefined,
    hasLogidFilter !== 'all' ? { key: 'logid', label: `Logid：${hasLogidFilter === 'yes' ? '有' : '无'}`, onClose: () => setHasLogidFilter('all') } : undefined,
    hasServerTimingFilter !== 'all' ? { key: 'serverTiming', label: `Server-Timing：${hasServerTimingFilter === 'yes' ? '有' : '无'}`, onClose: () => setHasServerTimingFilter('all') } : undefined,
    keyword.trim() ? { key: 'keyword', label: `关键词：${keyword.trim()}`, onClose: () => setKeyword('') } : undefined,
    blockedDomains.length > 0 ? { key: 'blocked', label: `屏蔽域名：${blockedDomains.length} 个`, onClose: () => { setBlockedDomains([]); setBlockedInput(''); } } : undefined,
  ].filter((item): item is { key: string; label: string; onClose: () => void } => Boolean(item));

  const resetFilters = () => {
    setCat('all');
    setStatus('all');
    setIssueFilter('all');
    setMethodFilter('all');
    setDomainFilter('all');
    setHasLogidFilter('all');
    setHasServerTimingFilter('all');
    setKeyword('');
    setBlockedInput('');
    setBlockedDomains([]);
    setFocusedRequestIds(undefined);
    setSelected(null);
    setDetailOpen(false);
    detailTriggerRef.current = null;
    setHighlightIds(new Set());
    setTimeSelection(null);
  };

  const requestDetail = (
    <ResponsiveRequestDetail
      open={detailOpen && !!selected}
      title={selected ? (
        <div className="har-request-detail-heading">
          <Badge color={recordedStatusColor(selected)} />
          <span title={sanitizeHarUrl(selected.url)}>{selected.name}<small>{selected.domain}</small></span>
        </div>
      ) : 'HAR 请求详情'}
      ariaLabel="HAR 请求详情"
      triggerRef={detailTriggerRef}
      fallbackFocusRef={tableContainer}
      onClose={() => setDetailOpen(false)}
    >
      {selected ? (
        // A new request owns fresh body/read/copy state, including pending manual reads.
        <HarRequestDetail key={selected.id} entry={selected} allEntries={result.entries} bodySource={bodySource} />
      ) : null}
    </ResponsiveRequestDetail>
  );

  return (
    <div className={`request-detail-layout har-network-workbench ${!detailSlot && detailOpen && selected ? 'request-detail-layout--open' : ''}`}>
      <div
        ref={tableContainer}
        className="request-detail-layout__master"
        tabIndex={-1}
        aria-label="HAR 请求列表"
        style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, maxWidth: '100%', overflow: 'hidden' }}
      >
      {navigationError !== null ? (
        <Alert
          type="warning"
          showIcon
          closable
          message={`无法定位 HAR 请求 #${navigationError}`}
          description="该请求不属于当前分析结果或已随文件切换失效；当前筛选和选择未被改动。"
          onClose={() => setNavigationError(null)}
        />
      ) : null}
      {visibleTableWidth > containerWidth && (
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          当前列的最小宽度超过可用空间；请在表格内横向滚动，或减少扩展列。
        </div>
      )}
      <HarTimelineOverview entries={overviewEntries} fullRange={fullWaterfallRange} selection={timeSelection}
        markers={overviewMarkers} width={containerWidth} onChange={setTimeSelection} />
      {/* 高亮样式注入 */}
      <style>{`
        .har-request-row-highlight td {
          background-color: rgba(245, 158, 11, 0.12) !important;
          animation: harHighlightPulse 2s ease-in-out;
        }
        @keyframes harHighlightPulse {
          0% { background-color: rgba(245, 158, 11, 0.3); }
          100% { background-color: rgba(245, 158, 11, 0.12); }
        }
      `}</style>
      {/* 第一行：类型筛选 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {CATEGORY_LABELS.map(c => {
          const count = c.key === 'all' ? result.totalRequests : result.typeCounts[c.key as keyof typeof result.typeCounts] || 0;
          const isActive = category === c.key;
          const st = filterTagStyle(c.key);
          return (
            <button
              key={c.key}
              type="button"
              aria-pressed={isActive}
              onClick={() => setCat(c.key)}
              style={{
                appearance: 'none',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '6px 14px',
                borderRadius: 8,
                fontSize: 13,
                fontWeight: isActive ? 700 : 500,
                color: isActive ? st.color : 'var(--text-secondary)',
                background: isActive ? st.bg : 'var(--bg-elevated)',
                border: `1.5px solid ${isActive ? st.color : 'var(--border-color)'}`,
                transform: isActive ? 'scale(1.02)' : 'scale(1)',
                transition: 'all 0.2s',
                fontFamily: 'inherit',
              }}
            >
              {c.label}
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  lineHeight: '16px',
                  padding: '0 6px',
                  borderRadius: 10,
                  background: isActive ? st.color : 'var(--border-color)',
                  color: isActive ? '#fff' : 'var(--text-muted)',
                }}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* 第二行：状态筛选 + 计数 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)', marginRight: 2 }}>状态：</span>
          {STATUS_FILTERS.map(f => {
            const isActive = status === f.key;
            return (
              <button
                key={f.key}
                type="button"
                aria-pressed={isActive}
                onClick={() => setStatus(f.key)}
                style={{
                  appearance: 'none',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  padding: '6px 14px',
                  borderRadius: 8,
                  fontSize: 13,
                  fontWeight: isActive ? 700 : 500,
                  color: isActive ? f.color : 'var(--text-secondary)',
                  background: isActive ? f.bg : 'var(--bg-elevated)',
                  border: `1.5px solid ${isActive ? f.color : 'var(--border-color)'}`,
                  transform: isActive ? 'scale(1.02)' : 'scale(1)',
                  transition: 'all 0.2s',
                  fontFamily: 'inherit',
                }}
              >
                {f.label}
              </button>
            );
          })}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Select
            aria-label="HAR 列表浏览方式"
            size="small"
            value={listMode}
            onChange={setListMode}
            style={{ width: 130 }}
            options={[
              { value: 'continuous', label: '连续滚动' },
              { value: 'paged', label: '分页浏览' },
            ]}
          />
          <Select
            aria-label="Waterfall 排序"
            size="small"
            value={waterfallSort}
            onChange={value => setWaterfallSort(value as HarWaterfallSortKey)}
            style={{ width: 190 }}
            options={[
              { value: 'start-time', label: 'Waterfall：Start Time' },
              { value: 'response-time', label: 'Waterfall：Response Time' },
              { value: 'end-time', label: 'Waterfall：End Time' },
              { value: 'total-duration', label: 'Waterfall：Total Duration' },
              { value: 'latency', label: 'Waterfall：Latency' },
            ]}
          />
          <span style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
            共 {filtered.length} 条请求
            {hasActiveFilters ? `（已从 ${result.totalRequests} 条中筛选）` : ''}
          </span>
        </div>
      </div>

      {/* 第三行：搜索框独占一行 */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <Input
          allowClear
          aria-label="按 URL 关键词过滤 HAR 请求"
          placeholder="按 URL 关键词过滤"
          prefix={<SearchOutlined style={{ color: 'var(--text-muted)' }} />}
          value={keyword}
          onChange={e => setKeyword(e.target.value)}
          style={{ flex: 1 }}
        />
        <Input
          allowClear
          aria-label="设置 HAR 屏蔽域名"
          placeholder="屏蔽域名（逗号分隔）"
          value={blockedInput}
          onChange={e => {
            const val = e.target.value;
            setBlockedInput(val);
            setBlockedDomains(val.split(/[,\s]+/).filter(Boolean).map(d => d.toLowerCase()));
          }}
          style={{ flex: 1 }}
        />
        {hasActiveFilters && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              width: '100%',
              padding: '8px 10px',
              borderRadius: 12,
              border: '1px solid rgba(14, 116, 144, 0.18)',
              background: 'linear-gradient(135deg, rgba(236, 254, 255, 0.72), rgba(248, 250, 252, 0.88))',
              boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.75)',
            }}
          >
            <span style={{ fontSize: 12, color: '#0e7490', fontWeight: 700, marginRight: 2 }}>
              已启用 {activeFilterCount} 个筛选
            </span>
            {activeFilterChips.map(chip => (
              <button
                key={chip.key}
                type="button"
                onClick={chip.onClose}
                title={`取消${chip.label}`}
                style={{
                  appearance: 'none',
                  border: '1px solid rgba(14, 116, 144, 0.22)',
                  background: 'rgba(255,255,255,0.86)',
                  color: '#155e75',
                  borderRadius: 999,
                  padding: '4px 8px 4px 10px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  maxWidth: 260,
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  lineHeight: 1.2,
                  boxShadow: '0 1px 2px rgba(15, 23, 42, 0.06)',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chip.label}</span>
                <CloseOutlined style={{ fontSize: 10, color: '#0e7490', flexShrink: 0 }} />
              </button>
            ))}
            <Button size="small" type="text" icon={<CloseOutlined />} onClick={resetFilters} style={{ marginLeft: 'auto', color: '#0e7490' }}>
              全部清空
            </Button>
          </div>
        )}
      </div>

      {/* 第四行：主问题快捷筛选 */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: 'var(--text-muted)', marginRight: 2 }}>主问题：</span>
        {ISSUE_FILTERS.map(item => {
          const isActive = issueFilter === item.key;
          return (
            <button
              key={item.key}
              type="button"
              aria-pressed={isActive}
              onClick={() => setIssueFilter(isActive && item.key !== 'all' ? 'all' : item.key)}
              style={{
                appearance: 'none',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: isActive && item.key !== 'all' ? '5px 8px 5px 11px' : '5px 11px',
                borderRadius: 999,
                fontSize: 12,
                fontWeight: isActive ? 700 : 500,
                color: isActive ? '#0e7490' : 'var(--text-secondary)',
                background: isActive ? 'linear-gradient(135deg, #ecfeff, #cffafe)' : 'var(--bg-elevated)',
                border: `1px solid ${isActive ? 'rgba(14, 116, 144, 0.45)' : 'var(--border-color)'}`,
                boxShadow: isActive ? '0 2px 8px rgba(14, 116, 144, 0.12)' : 'none',
                fontFamily: 'inherit',
              }}
            >
              {item.label}
              {isActive && item.key !== 'all' && (
                <CloseOutlined style={{ fontSize: 9, color: '#0e7490' }} />
              )}
            </button>
          );
        })}
        <Button size="small" type="text" onClick={() => setShowMoreFilters(v => !v)}>
          {showMoreFilters ? '收起更多筛选' : '更多筛选'}
        </Button>
      </div>

      {showMoreFilters && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: 10,
            padding: 12,
            border: '1px solid var(--border-color)',
            borderRadius: 10,
            background: 'var(--bg-surface)',
          }}
        >
          <Select
            size="small"
            value={methodFilter}
            onChange={setMethodFilter}
            options={[
              { value: 'all', label: '全部 Method' },
              { value: 'GET', label: 'GET' },
              { value: 'POST', label: 'POST' },
              { value: 'OPTIONS', label: 'OPTIONS' },
              { value: 'other', label: '其他 Method' },
            ]}
          />
          <Select
            size="small"
            value={domainFilter}
            onChange={setDomainFilter}
            options={[
              { value: 'all', label: '全部 Domain' },
              ...topDomains.map(domain => ({ value: domain, label: domain })),
            ]}
          />
          <Select
            size="small"
            value={hasLogidFilter}
            onChange={setHasLogidFilter}
            options={[
              { value: 'all', label: '全部 logid' },
              { value: 'yes', label: '有 x-tt-logid' },
              { value: 'no', label: '无 x-tt-logid' },
            ]}
          />
          <Select
            size="small"
            value={hasServerTimingFilter}
            onChange={setHasServerTimingFilter}
            options={[
              { value: 'all', label: '全部 Server-Timing' },
              { value: 'yes', label: '有 Server-Timing' },
              { value: 'no', label: '无 Server-Timing' },
            ]}
          />
          <Select
            mode="multiple"
            size="small"
            value={visibleColumnKeys.filter(key => !REQUIRED_COLUMN_KEYS.includes(key))}
            onChange={keys => setVisibleColumnKeys([...REQUIRED_COLUMN_KEYS, ...(keys as HarColumnKey[])])}
            options={COLUMN_OPTIONS.map(item => ({ value: item.key, label: item.label }))}
            maxTagCount="responsive"
            placeholder="添加扩展列"
          />
        </div>
      )}

      {result.pageMarkers?.length ? (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
          <span style={{ color: 'var(--text-muted)' }}>Page markers:</span>
          {result.pageMarkers.map((marker, index) => (
            <span
              key={`${marker.pageId || index}`}
              style={{
                display: 'inline-flex',
                gap: 6,
                alignItems: 'center',
                padding: '4px 8px',
                borderRadius: 999,
                border: '1px solid var(--border-color)',
                background: 'var(--bg-surface)',
                color: 'var(--text-secondary)',
                fontFamily: 'var(--font-mono)',
              }}
              title={marker.title || marker.pageId || undefined}
            >
              {marker.domContentLoadedMs !== undefined && <span>DCL {formatHarTime(marker.domContentLoadedMs)}</span>}
              {marker.loadMs !== undefined && <span>Load {formatHarTime(marker.loadMs)}</span>}
            </span>
          ))}
        </div>
      ) : null}

      {filtering && (
        <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--text-muted)' }}>
          筛选中...
        </div>
      )}
      <Spin spinning={filtering} size="small">
        {/* Continuous Network browsing remains the default; pagination shares
            the same complete data, filters and ordering instead of a preview. */}
        <Table<HarRequestEntry>
          ref={tableRef}
          className="har-request-table"
          components={TABLE_COMPONENTS}
          columns={visibleColumns.map(column => ({ ...column, sortOrder: column.key === tableSort.key ? tableSort.order : null }))}
          dataSource={sortedFiltered}
          rowKey="id"
          size="small"
          tableLayout="fixed"
          scroll={{ x: visibleTableWidth, y: useVirtualScroll ? 560 : 'calc(100vh - 320px)' }}
          virtual={useVirtualScroll}
          onChange={(pagination, __, sorter) => {
            setTableSort(Array.isArray(sorter) ? {} : { key: sorter.columnKey, order: sorter.order });
            if (listMode === 'paged') {
              setPage(pagination.current ?? 1);
              setPageSize(pagination.pageSize ?? 50);
            }
          }}
          pagination={listMode === 'paged' ? {
            current: page, pageSize, showSizeChanger: true, pageSizeOptions: [50, 100, 200],
            showTotal: total => `共 ${total} 条请求`,
          } : false}
          onRow={(record, index) => ({
            tabIndex: visibleSelectedId === record.id || (visibleSelectedId === null && index === 0) ? 0 : -1,
            'aria-label': `打开请求 ${record.name} 详情`,
            onClick: event => {
              openRequestDetail(record, event.currentTarget);
            },
            onKeyDown: event => {
              if (event.target !== event.currentTarget) return;
              if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
                const currentIndex = keyboardEntries.findIndex(item => item.id === record.id);
                if (currentIndex < 0 || keyboardEntries.length === 0) return;
                let targetIndex = currentIndex;
                if (event.key === 'Home') targetIndex = 0;
                else if (event.key === 'End') targetIndex = keyboardEntries.length - 1;
                else targetIndex = Math.max(0, Math.min(keyboardEntries.length - 1, currentIndex + (event.key === 'ArrowDown' ? 1 : -1)));
                const targetRecord = keyboardEntries[targetIndex];
                event.preventDefault();
                setSelected(targetRecord);
                if (listMode === 'paged') {
                  const targetPage = Math.floor(targetIndex / pageSize) + 1;
                  if (targetPage !== page) {
                    // Focus after React commits the destination rows.
                    pagedFocusRequestId.current = targetRecord.id;
                    setPage(targetPage);
                    return;
                  }
                } else {
                  tableRef.current?.scrollTo({ key: targetRecord.id });
                }
                const targetRow = tableContainer.current
                  ?.querySelector<HTMLElement>(`.ant-table-row[data-row-key="${targetRecord.id}"]`);
                if (targetRow) detailTriggerRef.current = targetRow;
                const focusTarget = () => {
                  const targetRow = tableContainer.current
                    ?.querySelector<HTMLElement>(`.ant-table-row[data-row-key="${targetRecord.id}"]`);
                  targetRow?.focus({ preventScroll: true });
                  return Boolean(targetRow);
                };
                if (!focusTarget()) requestAnimationFrame(() => { focusTarget(); });
                return;
              }
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              openRequestDetail(record, event.currentTarget);
            },
            style: { cursor: 'pointer' },
          })}
          rowClassName={rowClassName}
        />
      </Spin>
      </div>

      {detailSlot?.host ? createPortal(requestDetail, detailSlot.host) : requestDetail}
    </div>
  );
};

export default HarRequestTable;
