import { Tooltip } from 'antd';
import type { HarRequestEntry } from '../../harParser';
import { formatHarTime } from '../../harParser';
import type { HarRequestIssue } from '../../diagnosis/shared/harRequestIssue';
import type { HarWaterfallMarkerPosition, HarWaterfallRange } from '../../diagnosis/shared/harWaterfall';
import { getHarWaterfallPosition, getHarWaterfallSegments } from '../../diagnosis/shared/harWaterfall';

interface HarWaterfallCellProps {
  entry: HarRequestEntry;
  range: HarWaterfallRange;
  markers?: HarWaterfallMarkerPosition[];
  issue: HarRequestIssue;
}

const HarWaterfallCell: React.FC<HarWaterfallCellProps> = ({ entry, range, markers = [], issue }) => {
  const position = getHarWaterfallPosition(entry, range);
  const segments = getHarWaterfallSegments(entry, range);

  if (!position.available) {
    return (
      <span
        role="img"
        aria-label="当前范围无法绘制请求瀑布图：请求时间范围不可用、跨度为零，或请求不在所选区间内"
        style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontSize: 12 }}
      >
        不可绘制
      </span>
    );
  }

  const minWidth = entry.time <= 0 ? 2 : entry.time < 1 ? 3 : 4;
  const segmentSummary = segments.length > 0
    ? segments.map(segment => `${segment.label} ${formatHarTime(segment.durationMs)}`).join('；')
    : '未记录可定位阶段';
  const markerSummary = markers.length > 0
    ? `；页面标记：${markers.map(marker => marker.label).join('、')}`
    : '';
  const accessibleSummary = [
    '请求瀑布图',
    `开始：${entry.startedDateTime || '未记录'}`,
    `相对起点：${formatHarTime(position.startOffsetMs)}`,
    `阶段：${segmentSummary}`,
    `总耗时：${formatHarTime(position.durationMs)}`,
    `主要问题：${issue.label}${markerSummary}`,
  ].join('；');
  const tooltip = (
    <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, lineHeight: 1.6 }}>
      <div>Started: {entry.startedDateTime || '-'}</div>
      <div>Offset: {formatHarTime(position.startOffsetMs)}</div>
      {segments.length > 0
        ? segments.map(segment => (
            <div key={segment.key}>{segment.label}: {formatHarTime(segment.durationMs)}</div>
          ))
        : <div>Phases: 未记录可定位阶段</div>}
      <div>Total: {formatHarTime(position.durationMs)}</div>
      <div>主问题: {issue.label}</div>
      {markers.length > 0 && <div>页面标记: {markers.map(marker => marker.label).join('、')}</div>}
    </div>
  );

  return (
    <Tooltip title={tooltip} placement="topLeft">
      <div
        role="img"
        aria-label={accessibleSummary}
        style={{
          position: 'relative',
          width: '100%',
          height: 18,
          borderRadius: 4,
          background: 'var(--bg-base)',
          border: '1px solid var(--border-color)',
          boxSizing: 'border-box',
          overflow: 'hidden',
        }}
      >
        {markers.map(marker => (
          <span
            key={marker.key}
            title={marker.label}
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: `${marker.leftPercent}%`,
              top: 0,
              bottom: 0,
              width: 1,
              background: marker.color,
              opacity: 0.75,
              zIndex: 2,
            }}
          />
        ))}
        <div
          style={{
            position: 'absolute',
            left: `${position.leftPercent}%`,
            top: 4,
            width: `${position.widthPercent}%`,
            minWidth,
            maxWidth: `${100 - position.leftPercent}%`,
            height: 10,
            borderRadius: 3,
            overflow: 'hidden',
            border: `1px solid ${entry.isSlow ? 'var(--color-warning)' : 'var(--color-info)'}`,
            boxSizing: 'border-box',
            background: 'var(--bg-surface)',
          }}
        >
          {segments.map(segment => {
            const width = segment.durationMs > 0 && segment.widthPercent < 1 ? 2 : `${segment.widthPercent}%`;
            return (
              <span
                key={segment.key}
                style={{
                  position: 'absolute',
                  left: `${segment.leftPercent}%`,
                  top: 0,
                  height: '100%',
                  width,
                  background: segment.color,
                  border: segment.striped ? '1px dashed var(--text-muted)' : undefined,
                  boxSizing: 'border-box',
                }}
              />
            );
          })}
        </div>
      </div>
    </Tooltip>
  );
};

export default HarWaterfallCell;
