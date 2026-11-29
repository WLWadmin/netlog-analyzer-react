import { Tooltip } from 'antd';
import { HarRequestEntry, formatHarTime } from '../../harParser';
import { normalizeHarTiming, type HarDisplayTimingPhaseKey } from '../../diagnosis/shared/harTimingNormalization';
import { getHarTimingCompleteness, HAR_TIMING_CONTRADICTION, HAR_TIMING_LIMITATION } from '../../diagnosis/shared/harTimingCompleteness';

interface HarTimingChartProps {
  entry: HarRequestEntry;
}

interface TimingRow {
  group: string;
  key: HarDisplayTimingPhaseKey;
  label: string;
  help: string;
  color: string;
}

interface RowPosition {
  left: number;
  width: number;
}

function timingRowLabel(row: TimingRow, phase?: ReturnType<typeof normalizeHarTiming>['phases'][number]): string {
  return row.key === 'tcp' && phase?.attributionAvailable === false
    ? 'Initial connection (unsplit)'
    : row.label;
}

const TIMING_ROWS: TimingRow[] = [
  { group: 'Resource Scheduling', key: 'queueing', label: 'Queueing', help: 'Chrome 记录的浏览器排队/连接槽调度', color: 'var(--text-muted)' },
  { group: 'Connection Start', key: 'stalled', label: 'Stalled / Blocked', help: 'HAR blocked 总量中无法归入 Queueing/Proxy 的部分', color: 'var(--text-secondary)' },
  { group: 'Connection Start', key: 'proxy', label: 'Proxy negotiation', help: 'Chrome 记录的代理协商耗时', color: 'var(--border-light)' },
  { group: 'Connection Start', key: 'dns', label: 'DNS Lookup', help: '域名解析', color: 'var(--color-info)' },
  { group: 'Connection Start', key: 'tcp', label: 'Initial connection (TCP)', help: 'TCP 建连；当 HAR 同时有 connect 和 ssl 时，TCP = connect - ssl', color: 'var(--accent-orange)' },
  { group: 'Connection Start', key: 'ssl', label: 'SSL', help: 'TLS 握手；HAR 中 ssl 已包含在 connect 内，不会重复加入总耗时', color: 'var(--accent-purple)' },
  { group: 'Service Worker', key: 'service-worker-preparation', label: 'ServiceWorker Preparation', help: 'Service Worker 准备阶段，可能与标准 timing 重叠', color: 'var(--accent-cyan)' },
  { group: 'Service Worker', key: 'service-worker-request', label: 'Request to ServiceWorker', help: '请求交给 Service Worker 的阶段，可能与标准 timing 重叠', color: 'var(--accent-cyan)' },
  { group: 'Request / Response', key: 'send', label: 'Request sent', help: '发送请求', color: 'var(--color-info)' },
  { group: 'Request / Response', key: 'wait', label: 'Waiting for response', help: '从请求发送完成到响应开始的浏览器侧等待时间，不能单独确认服务端内部瓶颈', color: 'var(--color-success)' },
  { group: 'Request / Response', key: 'receive', label: 'Content Download', help: '下载响应内容', color: 'var(--color-primary)' },
];

function buildPositions(rows: TimingRow[], timing: ReturnType<typeof normalizeHarTiming>, denom: number): Map<HarDisplayTimingPhaseKey, RowPosition> {
  const positions = new Map<HarDisplayTimingPhaseKey, RowPosition>();
  rows.forEach(row => {
    const phase = timing.phases.find(p => p.key === row.key);
    if (!phase?.available || phase.positionAvailable === false) {
      positions.set(row.key, { left: 0, width: 0 });
      return;
    }
    positions.set(row.key, {
      left: (phase.startOffsetMs / denom) * 100,
      width: (phase.durationMs / denom) * 100,
    });
  });
  return positions;
}

function groupRows(rows: TimingRow[]): { group: string; rows: TimingRow[] }[] {
  const groups: { group: string; rows: TimingRow[] }[] = [];
  rows.forEach(row => {
    const last = groups[groups.length - 1];
    if (last && last.group === row.group) {
      last.rows.push(row);
    } else {
      groups.push({ group: row.group, rows: [row] });
    }
  });
  return groups;
}

// 请求耗时瀑布图（浏览器 Network Timing 风格）
const HarTimingChart: React.FC<HarTimingChartProps> = ({ entry }) => {
  const normalized = normalizeHarTiming(entry);
  const completeness = getHarTimingCompleteness(entry);
  const denom = Math.max(normalized.totalMs || 0, normalized.accountedMs, 1);
  const positions = buildPositions(TIMING_ROWS, normalized, denom);
  const phaseByKey = new Map(normalized.phases.map(phase => [phase.key, phase]));
  const primary = TIMING_ROWS
    .map(row => {
      const phase = phaseByKey.get(row.key);
      return { row, label: timingRowLabel(row, phase), duration: phase?.durationMs || 0 };
    })
    .filter(item => item.duration > 0)
    .sort((a, b) => b.duration - a.duration)[0];
  const primaryPercent = primary ? Math.round((primary.duration / denom) * 100) : 0;
  const queueing = phaseByKey.get('queueing');
  const queueingAvailable = Boolean(queueing?.available);
  const requestSent = phaseByKey.get('send');
  const requestStartedAvailable = Boolean(requestSent?.available && requestSent.positionAvailable !== false);
  const requestStarted = requestSent?.startOffsetMs || 0;
  const unaccounted = normalized.unaccountedMs;
  const groups = groupRows(TIMING_ROWS);

  const hasRecordedTiming = normalized.phases.some(phase => phase.available);

  return (
    <section aria-label="HAR 请求 Timing 明细" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {!completeness.complete && (
        <div role="note" style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          <strong>{normalized.contradictory ? 'Timing 数据矛盾：' : 'Timing 不完整：'}</strong>
          {completeness.contradictions.map(path => <div key={path}>{path}</div>)}
          {completeness.unavailable.map(field => (
            <div key={field.key}>{field.sourcePath}：{field.label}</div>
          ))}
          {normalized.contradictory ? HAR_TIMING_CONTRADICTION : HAR_TIMING_LIMITATION} 已知阶段可显示耗时；缺少前置阶段时不绘制推算位置。
        </div>
      )}
      <div
        style={{
          padding: '12px 14px',
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-color)',
          borderRadius: 10,
          fontSize: 13,
          color: 'var(--text-secondary)',
          lineHeight: 1.6,
        }}
      >
        {!completeness.complete ? '仅展示已记录的阶段耗时，无法完整判断耗时分布。' : primary ? (
          <>
            主要耗时：
            <strong style={{ color: 'var(--text-primary)' }}> {primary.label} {formatHarTime(primary.duration)}</strong>
            ，约占总耗时 {primaryPercent}%。
          </>
        ) : (
          '各阶段耗时较分散或 HAR 未记录阶段 timing，未发现单一阶段明显突出。'
        )}
      </div>

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13, color: 'var(--text-muted)' }}>
        <span>Queueing <strong style={{ color: 'var(--text-primary)', fontFamily: queueingAvailable ? 'var(--font-mono)' : undefined }}>{queueingAvailable ? formatHarTime(queueing?.durationMs || 0) : '未记录'}</strong></span>
        <span>Request started <strong style={{ color: 'var(--text-primary)', fontFamily: requestStartedAvailable ? 'var(--font-mono)' : undefined }}>{requestStartedAvailable ? formatHarTime(requestStarted) : '未记录'}</strong></span>
        <span>Total <strong style={{ color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>{completeness.totalAvailable ? formatHarTime(normalized.totalMs) : '未记录'}</strong></span>
        <span>Accounted <strong style={{ color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>{hasRecordedTiming ? formatHarTime(normalized.accountedMs) : '未记录'}</strong></span>
      </div>

      {!hasRecordedTiming ? (
        <div style={{ padding: '24px 16px', textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-surface)', border: '1px solid var(--border-color)', borderRadius: 10 }}>
          HAR 未记录可展示的 Timing 阶段。
        </div>
      ) : (
        <div
          style={{
            overflowX: 'auto',
            paddingBottom: 4,
          }}
        >
          <div className="har-timing-grid" style={{ minWidth: 620 }}>
            <div
              className="har-timing-grid__row"
              style={{
                display: 'grid',
                gridTemplateColumns: '190px minmax(240px, 1fr) 90px',
                gap: 12,
                padding: '6px 0',
                borderBottom: '1px solid var(--border-color)',
                fontSize: 11,
                color: 'var(--text-muted)',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: 0.5,
              }}
            >
              <span>Phase</span>
              <span>Timeline</span>
              <span style={{ textAlign: 'right' }}>Duration</span>
            </div>

            {groups.map(group => (
              <div key={group.group}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 700, margin: '14px 0 4px' }}>
                  {group.group}
                </div>
                {group.rows.map(row => {
                  const phase = phaseByKey.get(row.key);
                  const label = timingRowLabel(row, phase);
                  const available = Boolean(phase?.available);
                  const duration = phase?.durationMs || 0;
                  const pos = positions.get(row.key) || { left: 0, width: 0 };
                  const shouldMarker = duration > 0 && pos.width < 1;
                  const width = shouldMarker ? 3 : `${pos.width}%`;
                  return (
                    <div
                      key={row.key}
                      className="har-timing-grid__row"
                      role="group"
                      aria-label={`${label}：${available ? formatHarTime(duration) : '未记录'}。${row.help}${phase?.attributionAvailable === false ? '；SSL 字段缺失或非法，连接耗时无法拆分为 TCP 与 TLS' : ''}${available && phase?.positionAvailable === false ? '；缺少前置阶段，未绘制推算位置' : ''}`}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '190px minmax(240px, 1fr) 90px',
                        gap: 12,
                        alignItems: 'center',
                        padding: '7px 0',
                        opacity: available ? 1 : 0.5,
                      }}
                    >
                      <Tooltip title={row.help}>
                        <span style={{ fontSize: 13, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                          {label}
                        </span>
                      </Tooltip>
                      <div
                        aria-hidden="true"
                        style={{
                          height: 16,
                          background: 'var(--bg-base)',
                          border: '1px solid var(--border-color)',
                          borderRadius: 8,
                          position: 'relative',
                          overflow: 'hidden',
                        }}
                      >
                        {available && phase?.positionAvailable !== false && duration > 0 && (
                          <Tooltip title={`${label}: ${formatHarTime(duration)} (${((duration / denom) * 100).toFixed(1)}%)`}>
                            <div
                              style={{
                                position: 'absolute',
                                left: `${pos.left}%`,
                                width,
                                height: '100%',
                                background: row.color,
                                borderRadius: 4,
                              }}
                            />
                          </Tooltip>
                        )}
                        {available && phase?.positionAvailable === false && (
                          <span
                            style={{
                              position: 'absolute',
                              inset: 0,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: 'var(--text-muted)',
                              fontSize: 11,
                            }}
                          >
                            位置不可推算
                          </span>
                        )}
                      </div>
                      <span
                        style={{
                          textAlign: 'right',
                          fontSize: 13,
                          color: available ? 'var(--text-primary)' : 'var(--text-muted)',
                          fontFamily: available ? 'var(--font-mono)' : undefined,
                          fontWeight: duration > 0 ? 600 : 400,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {available ? formatHarTime(duration) : '未记录'}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}

      {unaccounted > 0 && (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.6 }}>
          说明：仍有
          <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}> {formatHarTime(unaccounted)} </span>
          耗时未在已记录阶段中拆分，图表按总耗时口径保留空白。
        </div>
      )}

      <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.6 }}>
        如果响应头包含 Server-Timing，下方 Server-Timing 区域可辅助后端定位服务端内部耗时；它不会和浏览器侧 Timing 合并到同一张图。
      </div>
    </section>
  );
};

export default HarTimingChart;
