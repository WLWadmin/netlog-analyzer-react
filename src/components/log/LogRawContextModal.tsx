import React, { useMemo } from 'react';
import { Modal, Tag, Button } from 'antd';
import { CopyOutlined, FileTextOutlined } from '@ant-design/icons';
import type { LogEntry } from '../../logParser';
import HighlightedText from './HighlightedText';
import { copyText } from '../../utils/copyText';

interface LogRawContextModalProps {
  open: boolean;
  onClose: () => void;
  entries: LogEntry[];
  centerEntryId: string | null;
  contextRadius?: number;
  keyword?: string;
}

const LogRawContextModal: React.FC<LogRawContextModalProps> = ({
  open,
  onClose,
  entries,
  centerEntryId,
  contextRadius = 20,
  keyword,
}) => {
  const { slice, startIndex, centerIndex } = useMemo(() => {
    if (!centerEntryId) return { slice: [] as LogEntry[], startIndex: 0, centerIndex: -1 };
    // Recorded physical lines retain input context even when the parser sorts
    // requests by time. Never locate duplicate text using rawLine equality.
    const ordered = [...entries].sort((a, b) => a.lineNumber && b.lineNumber ? a.lineNumber - b.lineNumber : 0);
    const idx = ordered.findIndex(e => e.id === centerEntryId);
    if (idx < 0) return { slice: [] as LogEntry[], startIndex: 0, centerIndex: -1 };
    const start = Math.max(0, idx - contextRadius);
    const end = Math.min(ordered.length, idx + contextRadius + 1);
    return { slice: ordered.slice(start, end), startIndex: start, centerIndex: idx };
  }, [entries, centerEntryId, contextRadius]);

  const center = slice.find(entry => entry.id === centerEntryId) ?? null;

  return (
    <Modal
      className="log-context-detail"
      open={open}
      onCancel={onClose}
      onOk={onClose}
      okText="关闭"
      cancelButtonProps={{ style: { display: 'none' } }}
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <FileTextOutlined />
          原始日志上下文
          {center && <Tag style={{ margin: 0, fontFamily: 'var(--font-mono)' }}>{center.id}</Tag>}
          {center?.lineNumber && <span>第 {center.lineNumber} 行</span>}
        </span>
      }
      width={980}
      styles={{ body: { paddingTop: 12 } }}
    >
      {center ? (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 12, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {center.timestamp} · {center.method} {center.url}
              <span style={{ margin: '0 6px' }}>·</span>
              已识别记录上下文：±{contextRadius} 条（共 {slice.length} 条）；未识别行见解析覆盖说明
            </div>
            <Button
              size="small"
              icon={<CopyOutlined />}
              onClick={async () => {
                const content = slice.map(e => e.rawLine).join('\n');
                await copyText(content);
              }}
            >
              复制上下文
            </Button>
          </div>
          <pre
            style={{
              margin: 0,
              maxHeight: 520,
              overflow: 'auto',
              padding: 12,
              border: '1px solid var(--border-color)',
              borderRadius: 8,
              background: 'var(--bg-surface)',
              fontSize: 12,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              fontFamily: 'var(--font-mono)',
            }}
          >
            {slice.map((e, i) => {
              const absoluteIndex = startIndex + i;
              const isCenter = absoluteIndex === centerIndex;
              return (
                <div
                  key={e.id}
                  data-log-context-line={e.lineNumber}
                  data-current={isCenter}
                  style={{
                    padding: '2px 6px',
                    borderRadius: 6,
                    background: isCenter ? 'rgba(59, 130, 246, 0.12)' : 'transparent',
                    border: isCenter ? '1px solid rgba(59, 130, 246, 0.25)' : '1px solid transparent',
                  }}
                >
                  <span style={{ color: 'var(--text-muted)', marginRight: 8 }}>{e.lineNumber ?? e.id}</span>
                  <HighlightedText text={e.rawLine} keyword={keyword} />
                </div>
              );
            })}
          </pre>
        </>
      ) : (
        <div style={{ padding: 24, color: 'var(--text-muted)' }}>未找到对应日志条目。</div>
      )}
    </Modal>
  );
};

export default LogRawContextModal;
