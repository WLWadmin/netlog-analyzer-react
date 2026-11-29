import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Input, Space, Table, Tag } from 'antd';
import WorkbenchDetail from '../shared/WorkbenchDetail';
import { getNetlogEventDetailInWorker, queryNetlogEventsInWorker } from '../../workers/workerClient';
import type { NetlogEventRow, QueryNetlogEventsResult } from '../../workers/netlogDatasetQuery';
import { useNavigation } from '../../contexts/NavigationContext';
import { DEFAULT_DATASET_EVENTS_FILTER_STATE } from './datasetEventsFilterState';
import { formatNetlogWallTime } from '../../utils/netlogTime';
import { useFileViewState, useFileViewPosition } from '../../contexts/useFileViewState';
import { getFileIdentity, sameFileIdentity } from '../../contexts/fileIdentity';
import { describeQualityCoverage } from '../../parsers/shared/qualityCoverage';

interface DatasetEventsTabProps {
  analysisId: string;
  result?: object;
}

const DatasetEventsTab: React.FC<DatasetEventsTabProps> = ({ analysisId, result }) => {
  const owner = useMemo(() => result ?? { analysisId }, [analysisId, result]);
  const fileIdentity = getFileIdentity(owner);
  const ownerKey = `${fileIdentity.fileKey}:${fileIdentity.fileRevision}`;
  const savedFilterState = DEFAULT_DATASET_EVENTS_FILTER_STATE;
  const [page, setPage] = useFileViewState(owner, 'events', 'page', 1);
  const [pageSize, setPageSize] = useFileViewState(owner, 'events', 'pageSize', savedFilterState.pageSize);
  const [errorOnly, setErrorOnly] = useFileViewState(owner, 'events', 'errorOnly', savedFilterState.errorOnly);
  const [sourceIdFilter, setSourceIdFilter] = useFileViewState(owner, 'events', 'sourceId', savedFilterState.sourceIdFilter);
  const [sourceChainIdFilter, setSourceChainIdFilter] = useFileViewState(owner, 'events', 'chain', savedFilterState.sourceChainIdFilter);
  const [typeIdFilter, setTypeIdFilter] = useFileViewState(owner, 'events', 'typeId', savedFilterState.typeIdFilter);
  const [typeNameFilter, setTypeNameFilter] = useFileViewState(owner, 'events', 'typeName', savedFilterState.typeNameFilter);
  const [sourceTypeNameFilter, setSourceTypeNameFilter] = useFileViewState(owner, 'events', 'sourceType', savedFilterState.sourceTypeNameFilter);
  const [phaseFilter, setPhaseFilter] = useFileViewState(owner, 'events', 'phase', savedFilterState.phaseFilter);
  const [startTimeFilter, setStartTimeFilter] = useFileViewState(owner, 'events', 'start', savedFilterState.startTimeFilter);
  const [endTimeFilter, setEndTimeFilter] = useFileViewState(owner, 'events', 'end', savedFilterState.endTimeFilter);
  const [searchTextFilter, setSearchTextFilter] = useFileViewState(owner, 'events', 'text', savedFilterState.searchTextFilter);
  const [eventId, setEventId] = useFileViewState<number | undefined>(owner, 'events', 'eventId', undefined);
  const [queryState, setQueryState] = useState<'loading' | 'complete' | 'partial' | 'cancelled' | 'failed'>('loading');
  const queryAbortRef = useRef<AbortController | undefined>(undefined);
  const containerRef = useRef<HTMLDivElement>(null);
  const detailTriggerRef = useRef<HTMLElement | null>(null);
  useFileViewPosition(owner, 'events', containerRef);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detail, setDetail] = useState('');
  const [queryResult, setQueryResult] = useState<QueryNetlogEventsResult>({
    analysisId,
    page: 1,
    pageSize: 100,
    total: 0,
    rows: [],
  });
  const querySeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const [navigationEvent, setNavigationEvent] = useState<{ ownerKey: string; analysisId: string; eventId: number; intentId: number; fieldPath?: string }>();
  const { intent, consumeIntent, revision, isCurrentRevision, isFileCurrent } = useNavigation();
  const ownerCurrent = useCallback(() => isCurrentRevision(revision) && isFileCurrent(fileIdentity),
    [revision, isCurrentRevision, isFileCurrent, fileIdentity]);

  useEffect(() => {
    setDetailOpen(false);
    setDetail('');
    setDetailLoading(false);
    // Both manual selection and evidence navigation share this generation.
    // Invalidate on session change/unmount even if no newer request is made.
    return () => { detailSeqRef.current += 1; };
  }, [analysisId, ownerKey, revision]);

  const openDetail = useCallback(async (eventId: number, fieldPath?: string) => {
    if (!ownerCurrent()) return;
    detailTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : containerRef.current;
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setDetailOpen(true);
    setDetail('');
    try {
      const raw = await getNetlogEventDetailInWorker({ analysisId, eventId });
      if (ownerCurrent() && seq === detailSeqRef.current) setDetail(raw === undefined
        ? '原始事件位置已失效，请从当前文件重新定位。'
        : `${fieldPath ? `原始 Event ID：${eventId}\n问题字段：${fieldPath}\n\n` : ''}${JSON.stringify(raw, null, 2)}`);
    } catch {
      if (ownerCurrent() && seq === detailSeqRef.current) setDetail('原始文件或事件位置已失效，读取失败，请重新定位原始事件。');
    } finally {
      if (ownerCurrent() && seq === detailSeqRef.current) setDetailLoading(false);
    }
  }, [analysisId, ownerCurrent]);

  useEffect(() => {
    if (!intent || !['expert', 'expert/events', 'events'].includes(intent.tab) || (intent.fileType && intent.fileType !== 'netlog')) return;
    if (intent.targetFile && !sameFileIdentity(intent.targetFile, getFileIdentity(owner))) return;
    if (intent.restoring) { consumeIntent(intent.id); return; }
    const filters = intent.filters;
    // A new evidence jump must not inherit a previous query's error/time/type
    // filters: those can hide the successful END needed to verify recovery.
    setErrorOnly(false);
    setSourceIdFilter('');
    setSourceChainIdFilter('');
    setTypeIdFilter('');
    setTypeNameFilter('');
    setSourceTypeNameFilter('');
    setPhaseFilter('');
    setStartTimeFilter('');
    setEndTimeFilter('');
    setSearchTextFilter('');
    if (filters?.sourceId) {
      setSourceIdFilter(filters.sourceId);
      setSourceChainIdFilter('');
    }
    if (filters?.sourceChainId) {
      setSourceChainIdFilter(filters.sourceChainId);
      setSourceIdFilter('');
    }
    if (filters?.errorOnly || filters?.errorCode) setErrorOnly(true);
    if (filters?.phase) setPhaseFilter(filters.phase);
    if (filters?.eventType && /^\d+$/.test(filters.eventType)) setTypeIdFilter(filters.eventType);
    else if (filters?.eventType) setTypeNameFilter(filters.eventType);
    const scrollEventId = intent.scrollTo?.type === 'event'
      && String(intent.scrollTo.id).match(/^\d+$/)
      ? Number(intent.scrollTo.id)
      : undefined;
    if (scrollEventId !== undefined) {
      setNavigationEvent({ ownerKey, analysisId, eventId: scrollEventId, intentId: intent.id, fieldPath: filters?.paramField });
    }
    setEventId(scrollEventId);
    setPage(1);
    consumeIntent(intent.id);
  }, [intent, consumeIntent, analysisId, owner, ownerKey, setErrorOnly, setSourceIdFilter, setSourceChainIdFilter, setTypeIdFilter, setTypeNameFilter, setSourceTypeNameFilter, setPhaseFilter, setStartTimeFilter, setEndTimeFilter, setSearchTextFilter, setEventId, setPage]);

  useEffect(() => {
    if (!navigationEvent || navigationEvent.analysisId !== analysisId || navigationEvent.ownerKey !== ownerKey) return;
    void openDetail(navigationEvent.eventId, navigationEvent.fieldPath);
  }, [analysisId, ownerKey, navigationEvent, openDetail]);

  const numericOrUndefined = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : undefined;
  };

  useEffect(() => {
    let cancelled = false;
    const querySeq = ++querySeqRef.current;
    const controller = new AbortController();
    queryAbortRef.current = controller;
    setLoading(true);
    setQueryState('loading');
    setQueryResult({ analysisId, page, pageSize, total: 0, rows: [] });
    if (!ownerCurrent()) {
      setLoading(false);
      setQueryState('cancelled');
      return;
    }
    queryNetlogEventsInWorker({
      analysisId,
      page,
      pageSize,
      errorOnly,
      sourceId: numericOrUndefined(sourceIdFilter),
      sourceChainId: numericOrUndefined(sourceChainIdFilter),
      typeId: numericOrUndefined(typeIdFilter),
      typeName: typeNameFilter.trim() || undefined,
      sourceTypeName: sourceTypeNameFilter.trim() || undefined,
      phase: numericOrUndefined(phaseFilter),
      startTime: numericOrUndefined(startTimeFilter),
      endTime: numericOrUndefined(endTimeFilter),
      searchText: searchTextFilter.trim() || undefined,
      eventId,
    }, { signal: controller.signal })
      .then(result => {
        if (ownerCurrent() && !cancelled && !controller.signal.aborted && querySeq === querySeqRef.current && result.analysisId === analysisId) {
          setQueryResult(result);
          setQueryState(result.hasMoreMatchesUnknown || result.state === 'partial' ? 'partial' : 'complete');
        }
      })
      .catch(() => {
        if (ownerCurrent() && !cancelled && querySeq === querySeqRef.current) setQueryState(controller.signal.aborted ? 'cancelled' : 'failed');
      })
      .finally(() => {
        if (ownerCurrent() && !cancelled && querySeq === querySeqRef.current) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [analysisId, ownerKey, ownerCurrent, page, pageSize, errorOnly, sourceIdFilter, sourceChainIdFilter, typeIdFilter, typeNameFilter, sourceTypeNameFilter, phaseFilter, startTimeFilter, endTimeFilter, searchTextFilter, eventId]);

  const clearFilters = () => {
    setEventId(undefined);
    setErrorOnly(false);
    setSourceIdFilter('');
    setSourceChainIdFilter('');
    setTypeIdFilter('');
    setTypeNameFilter('');
    setSourceTypeNameFilter('');
    setPhaseFilter('');
    setStartTimeFilter('');
    setEndTimeFilter('');
    setSearchTextFilter('');
    setPage(1);
  };

  const applySourceFilter = (sourceId: number) => {
    setEventId(undefined);
    setSourceIdFilter(String(sourceId));
    setSourceChainIdFilter('');
    setPage(1);
  };

  const applySourceChainFilter = (sourceId: number) => {
    setEventId(undefined);
    setSourceChainIdFilter(String(sourceId));
    setSourceIdFilter('');
    setPage(1);
  };

  const hasStructuredSearchFilter = Boolean(
    sourceIdFilter.trim() ||
    sourceChainIdFilter.trim() ||
    typeIdFilter.trim() ||
    typeNameFilter.trim() ||
    sourceTypeNameFilter.trim() ||
    phaseFilter.trim() ||
    startTimeFilter.trim() ||
    endTimeFilter.trim() ||
    errorOnly
  );
  const showRawScanResult = (queryState === 'complete' || queryState === 'partial')
    && queryResult.scanned !== undefined && Boolean(searchTextFilter);
  const queryIsLimited = queryState === 'partial' || queryState === 'failed'
    || Boolean(searchTextFilter && (!hasStructuredSearchFilter || (showRawScanResult && queryResult.hasMoreMatchesUnknown)));

  return (
    <div ref={containerRef} tabIndex={-1}><Card
      className="dataset-events-panel"
      title="Dataset Events"
      bordered={false}
    >
        <Space wrap className="dataset-events-filters">
          <Input
            allowClear
            size="small"
            style={{ width: 120 }}
            placeholder="sourceId"
            aria-label="sourceId"
            value={sourceIdFilter}
            onChange={(event) => { setEventId(undefined); setSourceIdFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 130 }}
            placeholder="sourceChainId"
            aria-label="sourceChainId"
            value={sourceChainIdFilter}
            onChange={(event) => { setEventId(undefined); setSourceChainIdFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 100 }}
            placeholder="typeId"
            aria-label="typeId"
            value={typeIdFilter}
            onChange={(event) => { setEventId(undefined); setTypeIdFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 150 }}
            placeholder="typeName"
            aria-label="typeName"
            value={typeNameFilter}
            onChange={(event) => { setEventId(undefined); setTypeNameFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 150 }}
            placeholder="sourceType"
            aria-label="sourceType"
            value={sourceTypeNameFilter}
            onChange={(event) => { setEventId(undefined); setSourceTypeNameFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 90 }}
            placeholder="phase"
            aria-label="phase"
            value={phaseFilter}
            onChange={(event) => { setEventId(undefined); setPhaseFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 110 }}
            placeholder="startTime"
            aria-label="startTime"
            value={startTimeFilter}
            onChange={(event) => { setEventId(undefined); setStartTimeFilter(event.target.value); setPage(1); }}
          />
          <Input
            allowClear
            size="small"
            style={{ width: 110 }}
            placeholder="endTime"
            aria-label="endTime"
            value={endTimeFilter}
            onChange={(event) => { setEventId(undefined); setEndTimeFilter(event.target.value); setPage(1); }}
          />
          <Input.Search
            allowClear
            size="small"
            style={{ width: 180 }}
            placeholder="text/params 搜索"
            aria-label="text/params 搜索"
            value={searchTextFilter}
            onChange={(event) => { setEventId(undefined); setSearchTextFilter(event.target.value); setPage(1); }}
          />
          <Button aria-pressed={errorOnly} onClick={() => { setEventId(undefined); setErrorOnly(prev => !prev); setPage(1); }}>
            仅错误事件
          </Button>
          <Button onClick={clearFilters}>清除筛选</Button>
          {loading && <Button onClick={() => {
            queryAbortRef.current?.abort();
            setQueryState('cancelled');
            setLoading(false);
          }}>取消查询</Button>}
        </Space>
      {eventId !== undefined && <div className="dataset-events-locate-action"><Button onClick={clearFilters}>退出事件定位，恢复普通查询</Button></div>}
      <Alert className="dataset-events-query-summary" type={queryIsLimited ? 'warning' : 'info'}
        title={{ loading: '查询中', complete: '查询完成（当前索引范围）', partial: '部分结果：扫描受限', cancelled: '查询已取消', failed: '查询失败' }[queryState]}
        description={<div className="dataset-events-query-summary__details">
          {queryState === 'partial' && queryResult.total === 0 && <p>已扫描范围零命中；未扫描范围未知，不能解释为全文件无结果。</p>}
          {queryState === 'cancelled' && <p>不再接收本次结果；正在进行的单次读取结束后停止，不释放当前文件。</p>}
          {queryState === 'failed' && <p>本次没有可确认结果，请重试或核对当前文件资源。</p>}
          <p><strong>文件覆盖范围</strong> {queryResult.coverage ? describeQualityCoverage(queryResult.coverage) : '原始记录分母未知；无法确认全文件覆盖。'}</p>
          {showRawScanResult && <p><strong>{queryResult.hasMoreMatchesUnknown ? 'Raw search 结果可能不完整' : 'Raw search 扫描完成'}</strong>
            {' '}已扫描 {queryResult.scanned?.toLocaleString()} 个候选事件。{queryResult.hasMoreMatchesUnknown && '可能还有更多命中，请缩小筛选范围后重试。'}</p>}
          {searchTextFilter && <p><strong>text/params 搜索会按需读取原始 event JSON</strong>{' '}
            {hasStructuredSearchFilter ? '搜索限于结构化条件筛出的候选；达到上限时会标记结果可能不完整。'
              : '未设置结构化筛选，系统只扫描有限的候选事件。可先按类型、来源或时间缩小范围。'}</p>}
          {(hasStructuredSearchFilter || searchTextFilter) && <p><strong>Dataset 查询条件</strong>{' '}
            {`sourceId=${sourceIdFilter || '*'}，sourceChainId=${sourceChainIdFilter || '*'}，typeId=${typeIdFilter || '*'}，typeName=${typeNameFilter || '*'}，sourceType=${sourceTypeNameFilter || '*'}，phase=${phaseFilter || '*'}，startTime=${startTimeFilter || '*'}，endTime=${endTimeFilter || '*'}，searchText=${searchTextFilter || '*'}，errorOnly=${errorOnly ? 'true' : 'false'}`}</p>}
        </div>} />
      <Table<NetlogEventRow>
        scroll={{ x: 1260 }}
        rowKey="eventId"
        loading={loading}
        dataSource={queryResult.rows}
        pagination={{
          current: page,
          pageSize,
          total: queryResult.total,
          showTotal: (total) => queryResult.hasMoreMatchesUnknown
            ? `当前已找到 ${total} 条，可能还有更多`
            : `共 ${total} 条`,
          showSizeChanger: true,
          onChange: (nextPage, nextPageSize) => {
            setPage(nextPage);
            setPageSize(nextPageSize);
          },
        }}
        columns={[
          { title: 'Event ID', dataIndex: 'eventId', width: 110 },
          {
            title: 'Time',
            dataIndex: 'time',
            width: 190,
            render: (value?: number) => (
              <span title={value !== undefined ? `${value}ms` : undefined}>
                {formatNetlogWallTime(value, queryResult.timeTickOffset)}
              </span>
            ),
          },
          { title: 'Type', dataIndex: 'typeName', render: (_, row) => row.quarantined ? row.typeName : `${row.typeName} (${row.typeId})` },
          {
            title: 'Source',
            dataIndex: 'sourceId',
            width: 260,
            render: (_, row) => row.quarantined ? <span>未知（仅原始证据）</span> : (
              <Space size={6}>
                <Button size="small" type="link" style={{ padding: 0 }} onClick={() => applySourceFilter(row.sourceId)}>
                  source#{row.sourceId}
                </Button>
                <Button size="small" type="link" style={{ padding: 0 }} onClick={() => applySourceChainFilter(row.sourceId)}>
                  chain#{row.sourceId}
                </Button>
                <Tag>{row.sourceTypeName}</Tag>
              </Space>
            ),
          },
          { title: 'Phase', dataIndex: 'phaseName', width: 140, render: (_, row) => row.quarantined ? '未知' : `${row.phaseName} (${row.phase})` },
          { title: 'Error', dataIndex: 'hasError', width: 90, render: (value, row) => row.quarantined ? <Tag>隔离</Tag> : value ? <Tag color="red">error</Tag> : <Tag>无错误字段</Tag> },
          { title: 'Byte range', key: 'byteRange', width: 170, render: (_, row) => `${row.byteStart} - ${row.byteEnd}` },
          {
            title: 'Detail',
            width: 100,
            render: (_, row) => <Button size="small" onClick={() => openDetail(row.eventId)}>查看</Button>,
          },
        ]}
      />
      <WorkbenchDetail
        open={detailOpen}
        triggerRef={detailTriggerRef}
        onClose={() => { detailSeqRef.current += 1; setDetailOpen(false); }}
      >
        <h3>Raw Event Detail</h3>
        <pre style={{ maxHeight: 600, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
          {detailLoading ? '正在读取...' : detail}
        </pre>
      </WorkbenchDetail>
    </Card></div>
  );
};

export default DatasetEventsTab;
