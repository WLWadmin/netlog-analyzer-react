import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Card, Input, Tag, Tooltip, Badge, Empty, Select, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  SearchOutlined,
  ApartmentOutlined,
  ClockCircleOutlined,
  WarningOutlined,
  FilterOutlined,
} from '@ant-design/icons';
import { SOURCE_CHAIN_PREVIEW_COUNT, SOURCE_CHAIN_SLOW_MS } from '../../constants/analysisThresholds';
import { getNetlogSourceChainDetailInWorker, getNetlogSourceChainInWorker } from '../../workers/workerClient';
import type { NetlogEventRow } from '../../workers/netlogDatasetQuery';
import type { NetlogSourceChainDetailView, NetlogSourceChainEdgeView, NetlogSourceChainNodeView, NetlogSourceChainView } from '../../workers/netlogDatasetViews';
import { useFileViewPosition, useFileViewState } from '../../contexts/useFileViewState';

interface DatasetSourceChainViewerProps {
  analysisId: string;
  result?: object;
  onNavigateToSource?: (sourceId: number) => void;
}

const SOURCE_TYPE_COLORS: Record<string, string> = {
  URL_REQUEST: '#0ea5e9',
  HTTP_STREAM_JOB: '#6366f1',
  HTTP_STREAM: '#8b5cf6',
  TRANSPORT_CONNECT_JOB: '#f59e0b',
  SOCKET: '#10b981',
  DNS_TRANSACTION: '#ec4899',
  CONNECT_JOB: '#f97316',
  HOST_RESOLVER_IMPL_JOB: '#14b8a6',
  SSL_CONNECT_JOB: '#eab308',
};

export default function DatasetSourceChainViewer({ analysisId, result, onNavigateToSource }: DatasetSourceChainViewerProps) {
  const owner = useMemo(() => result ?? { analysisId }, [result, analysisId]);
  const containerRef = useRef<HTMLDivElement>(null);
  useFileViewPosition(owner, 'netlog-source-chain', containerRef);
  const [view, setView] = useState<NetlogSourceChainView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useFileViewState(owner, 'netlog-source-chain', 'search', '');
  const [filterType, setFilterType] = useFileViewState<'all' | 'error' | 'slow'>(owner, 'netlog-source-chain', 'filter', 'all');
  const [expandedChain, setExpandedChain] = useFileViewState<number | null>(owner, 'netlog-source-chain', 'expanded', null);
  const [detail, setDetail] = useState<NetlogSourceChainDetailView | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailPage, setDetailPage] = useFileViewState(owner, 'netlog-source-chain', 'page', 1);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setView(null);
    getNetlogSourceChainInWorker({ analysisId })
      .then(result => {
        if (!cancelled) setView(result);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [analysisId]);

  useEffect(() => {
    if (expandedChain === null) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setDetail(null);
    setDetailLoading(true);
    setDetailError(null);
    getNetlogSourceChainDetailInWorker({ analysisId, sourceId: expandedChain, page: detailPage, pageSize: 20 })
      .then(result => {
        if (!cancelled) setDetail(result);
      })
      .catch(err => {
        if (!cancelled) setDetailError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [analysisId, expandedChain, detailPage]);

  const filteredChains = useMemo(() => {
    const chains = view?.chains || [];
    return chains.filter(chain => {
      if (filterType === 'error' && !chain.hasError) return false;
      if (filterType === 'slow' && chain.duration <= SOURCE_CHAIN_SLOW_MS) return false;
      const keyword = search.trim().toLowerCase();
      if (keyword && !chain.url.toLowerCase().includes(keyword)
        && !chain.path.some(node => `source#${node.id}`.includes(keyword))) return false;
      return true;
    });
  }, [view, filterType, search]);

  const stats = useMemo(() => ({
    totalChains: view?.chains.length || 0,
    errorChains: (view?.chains || []).filter(chain => chain.hasError).length,
    avgDepth: view?.chains.length
      ? ((view.chains.reduce((sum, chain) => sum + chain.depth, 0)) / view.chains.length).toFixed(1)
      : '0',
    maxDepth: view?.chains.length ? Math.max(...view.chains.map(chain => chain.depth)) : 0,
  }), [view]);

  if (error) {
    return (
      <Card>
        <Empty description={`Source Chain Dataset 读取失败：${error}`} />
      </Card>
    );
  }

  if (!view) {
    return (
      <Card loading>
        <div style={{ minHeight: 120 }} />
      </Card>
    );
  }

  if (view.chains.length === 0) {
    return (
      <Card>
        <Empty description="Dataset 中未发现 source_dependency 链路数据" />
      </Card>
    );
  }

  return (
    <div ref={containerRef} tabIndex={-1} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {view.evidenceGaps?.length ? (
        <Alert
          type="info"
          showIcon
          message="Source Chain evidence gaps"
          description={view.evidenceGaps.join('；')}
        />
      ) : null}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12 }}>
        <StatCard label="总链路数" value={stats.totalChains} />
        <StatCard label="含错误" value={stats.errorChains} color="#ef4444" />
        <StatCard label="平均深度" value={stats.avgDepth} />
        <StatCard label="最大深度" value={stats.maxDepth} />
      </div>

      <Card size="small" styles={{ body: { padding: '12px 16px' } }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <Input
            prefix={<SearchOutlined />}
            placeholder="搜索 URL 或 source#ID..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            style={{ width: 320 }}
            allowClear
          />
          <Select
            value={filterType}
            onChange={setFilterType}
            style={{ width: 140 }}
            options={[
              { value: 'all', label: '全部链路' },
              { value: 'error', label: '仅错误链路' },
              { value: 'slow', label: `慢请求 (>${SOURCE_CHAIN_SLOW_MS / 1000}s)` },
            ]}
          />
          <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
            <FilterOutlined /> 显示 {filteredChains.length} / {view.chains.length} 条链路
          </span>
        </div>
      </Card>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {filteredChains.slice(0, SOURCE_CHAIN_PREVIEW_COUNT).map((chain) => (
          <ChainCard
            key={chain.rootId}
            chain={chain}
            detail={expandedChain === chain.rootId ? detail : null}
            detailError={expandedChain === chain.rootId ? detailError : null}
            detailLoading={expandedChain === chain.rootId && detailLoading}
            expanded={expandedChain === chain.rootId}
            onToggle={() => {
              setDetailPage(1);
              setExpandedChain(expandedChain === chain.rootId ? null : chain.rootId);
            }}
            onDetailPageChange={setDetailPage}
            onNavigateToSource={onNavigateToSource}
          />
        ))}
        {filteredChains.length > SOURCE_CHAIN_PREVIEW_COUNT && (
          <div style={{ textAlign: 'center', padding: 16, color: 'var(--text-muted)', fontSize: 13 }}>
            仅显示前 {SOURCE_CHAIN_PREVIEW_COUNT} 条链路（共 {filteredChains.length} 条）
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({ label, value, color }: { label: string; value: string | number; color?: string }) {
  return (
    <div style={{ padding: '12px 16px', background: 'var(--bg-surface)', borderRadius: 10, border: '1px solid var(--border-color)' }}>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color: color || 'var(--text-primary)' }}>{value}</div>
    </div>
  );
}

function ChainCard({
  chain,
  detail,
  detailError,
  detailLoading,
  expanded,
  onToggle,
  onDetailPageChange,
  onNavigateToSource,
}: {
  chain: NetlogSourceChainView['chains'][number];
  detail: NetlogSourceChainDetailView | null;
  detailError: string | null;
  detailLoading: boolean;
  expanded: boolean;
  onToggle: () => void;
  onDetailPageChange: (page: number) => void;
  onNavigateToSource?: (sourceId: number) => void;
}) {
  const truncUrl = chain.url.length > 80 ? `${chain.url.substring(0, 80)}...` : chain.url;
  return (
    <Card
      size="small"
      styles={{ body: { padding: '12px 16px' } }}
      style={{
        border: chain.hasError ? '1px solid rgba(239, 68, 68, 0.3)' : '1px solid var(--border-color)',
        background: chain.hasError ? 'rgba(239, 68, 68, 0.02)' : 'var(--bg-surface)',
      }}
    >
      <div role="button" tabIndex={0} aria-expanded={expanded}
        aria-label={`展开链路 source#${chain.rootId}`}
        style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }} onClick={onToggle}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); }
        }}>
        <ApartmentOutlined style={{ color: '#6366f1', fontSize: 14 }} />
        <Tooltip title={chain.url}>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {truncUrl}
          </span>
        </Tooltip>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {chain.hasError && <Badge count={<WarningOutlined style={{ color: '#ef4444', fontSize: 12 }} />} />}
          {chain.host && <Tag style={{ margin: 0, fontSize: 11 }}>{chain.host}</Tag>}
          <Tag style={{ margin: 0, fontSize: 11 }}>
            <ClockCircleOutlined /> {chain.duration.toFixed(0)}ms
          </Tag>
          <Tag style={{ margin: 0, fontSize: 11 }} color="blue">深度 {chain.depth}</Tag>
        </div>
      </div>

      {expanded && (
        <div style={{ marginTop: 12, paddingLeft: 8 }}>
          {chain.evidenceGaps.length ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 10 }}
              message="链路证据不完整"
              description={chain.evidenceGaps.join('；')}
            />
          ) : null}
          <ChainPath nodes={chain.path} onNavigateToSource={onNavigateToSource} />
          <ChainDetail
            detail={detail}
            error={detailError}
            loading={detailLoading}
            onPageChange={onDetailPageChange}
          />
        </div>
      )}
    </Card>
  );
}

function ChainDetail({
  detail,
  error,
  loading,
  onPageChange,
}: {
  detail: NetlogSourceChainDetailView | null;
  error: string | null;
  loading: boolean;
  onPageChange: (page: number) => void;
}) {
  const edgeColumns: ColumnsType<NetlogSourceChainEdgeView> = [
    { title: 'from', width: 190, render: (_, row) => <span>{row.fromType}#{row.fromSourceId}</span> },
    { title: 'to', width: 190, render: (_, row) => <span>{row.toType}#{row.toSourceId}</span> },
    { title: 'sample event', width: 130, render: (_, row) => row.sampleEventId !== undefined ? <span>event#{row.sampleEventId}</span> : '-' },
    { title: 'byte range', width: 170, render: (_, row) => row.byteStart !== undefined && row.byteEnd !== undefined ? <span>{row.byteStart}-{row.byteEnd}</span> : '-' },
  ];
  const eventColumns: ColumnsType<NetlogEventRow> = [
    { title: 'eventId', dataIndex: 'eventId', width: 90 },
    { title: 'typeName', dataIndex: 'typeName', ellipsis: true },
    { title: 'source', width: 180, render: (_, row) => <span>{row.quarantined ? '未知（隔离事件）' : `${row.sourceTypeName}#${row.sourceId}`}</span> },
    { title: 'phase', dataIndex: 'phaseName', width: 120 },
    { title: 'byte range', width: 170, render: (_, row) => <span>{row.byteStart}-{row.byteEnd}</span> },
  ];

  if (error) {
    return <Alert type="warning" showIcon style={{ marginTop: 12 }} message="链路详情读取失败" description={error} />;
  }
  if (!detail && loading) {
    return <div style={{ marginTop: 12, padding: 16, color: 'var(--text-muted)' }}>正在读取链路详情...</div>;
  }
  if (!detail) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
      {detail.evidenceGaps.length ? (
        <Alert
          type="info"
          showIcon
          message="Detail evidence gaps"
          description={detail.evidenceGaps.join('；')}
        />
      ) : null}
      <div>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
          dependency edges ({detail.edges.length})
        </div>
        <Table
          rowKey={(row) => `${row.fromSourceId}-${row.toSourceId}-${row.sampleEventId ?? 'x'}`}
          size="small"
          loading={loading}
          columns={edgeColumns}
          dataSource={detail.edges}
          pagination={false}
        />
      </div>
      <div>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
          chain events
        </div>
        <Table
          rowKey="eventId"
          size="small"
          loading={loading}
          columns={eventColumns}
          dataSource={detail.events.rows}
          pagination={{
            current: detail.events.page,
            pageSize: detail.events.pageSize,
            total: detail.events.total,
            showSizeChanger: false,
            onChange: onPageChange,
          }}
        />
      </div>
    </div>
  );
}

function ChainPath({
  nodes,
  onNavigateToSource,
}: {
  nodes: NetlogSourceChainNodeView[];
  onNavigateToSource?: (sourceId: number) => void;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {nodes.map((node, index) => (
        <div key={node.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ width: 16, display: 'flex', justifyContent: 'center', color: 'var(--text-muted)' }}>
            {index > 0 ? '↳' : ''}
          </div>
          <Tag color={SOURCE_TYPE_COLORS[node.type] || 'default'} style={{ margin: 0, minWidth: 120, textAlign: 'center' }}>
            {node.type}
          </Tag>
          <button
            type="button"
            onClick={() => onNavigateToSource?.(node.id)}
            style={{ border: 0, background: 'transparent', padding: 0, cursor: onNavigateToSource ? 'pointer' : 'default', color: 'var(--accent-primary)' }}
          >
            source#{node.id}
          </button>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{node.eventCount} events</span>
          {node.firstEventId !== undefined && node.lastEventId !== undefined && (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              event#{node.firstEventId}-{node.lastEventId}
            </span>
          )}
          {node.hasError && (
            <Tag color="red" style={{ margin: 0 }}>
              error{node.errorCode !== undefined ? ` ${node.errorCode}` : ''}
            </Tag>
          )}
          {node.host && (
            <Tag style={{ margin: 0 }}>
              {node.host}
            </Tag>
          )}
        </div>
      ))}
    </div>
  );
}
