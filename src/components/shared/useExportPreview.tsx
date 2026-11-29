import { useEffect, useRef, useState } from 'react';
import { Button, Modal, message } from 'antd';
import { downloadTextFile } from '../../utils/downloadTextFile';
import { useNavigation } from '../../contexts/NavigationContext';
import { getFileIdentity } from '../../contexts/fileIdentity';
import { useDiagnosisReadingOwner } from './DiagnosisReadingContext';

interface ExportPreviewJob {
  filename: string;
  mime: string;
  text: string;
  formatLabel: string;
  scopeLabel: string;
}

interface PreviewState {
  owner: unknown;
  job: ExportPreviewJob;
  text: string;
}

// 这是 DOM 预览预算，不是导出大小上限；UTF-16 边界避开半个代理对。
const PREVIEW_CHAR_LIMIT = 32768;

/** 一次生成的快照供预览、复制、下载共用；换数据后旧快照不可操作。 */
export function useExportPreview(owner: unknown, sourceOwner?: object) {
  const { revision, isCurrentRevision, isFileCurrent } = useNavigation();
  const fallback = useRef({});
  const readingOwner = useDiagnosisReadingOwner(sourceOwner
    ?? (typeof owner === 'object' && owner !== null ? owner : fallback.current));
  const file = readingOwner === fallback.current ? undefined : getFileIdentity(readingOwner);
  const ownerLive = !file || isFileCurrent(file);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const mounted = useRef(true);
  const activeOwner = useRef(owner);
  const activePreview = useRef<PreviewState | null>(null);
  activeOwner.current = owner;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activePreview.current = null;
    };
  }, []);
  const valid = () => mounted.current && activeOwner.current === owner
    && isCurrentRevision(revision) && (!file || isFileCurrent(file));
  const rejectStale = () => {
    message.error('导出所属诊断会话或快照已失效，请从当前文件重新生成。');
  };
  useEffect(() => {
    activePreview.current = null;
    setPreview(null);
  }, [owner, revision, readingOwner, ownerLive]);
  const current = preview?.owner === owner && valid() ? preview : null;
  const close = () => {
    activePreview.current = null;
    setPreview(null);
  };
  const openExportPreview = (job: ExportPreviewJob) => {
    if (!valid()) { rejectStale(); return; }
    // 字符串本身不可变；复制 job 元数据避免调用方随后改写下载名或内容。
    const next: PreviewState = { owner, job: {
      filename: job.filename,
      mime: job.mime,
      text: job.text,
      formatLabel: job.formatLabel,
      scopeLabel: job.scopeLabel,
    }, text: job.text };
    activePreview.current = next;
    setPreview(next);
  };
  const copy = async () => {
    if (!current || !valid() || activePreview.current !== current) { rejectStale(); return; }
    try {
      await navigator.clipboard.writeText(current.text);
      if (!valid() || activePreview.current !== current) return;
      message.success('已复制完整导出内容');
    } catch {
      message.error('复制失败，请下载完整文件；预览可能仅显示部分内容');
    }
  };
  let previewEnd = Math.min(current?.text.length ?? 0, PREVIEW_CHAR_LIMIT);
  if (current && previewEnd < current.text.length
    && /[\uD800-\uDBFF]/.test(current.text[previewEnd - 1])) previewEnd -= 1;
  const previewText = current?.text.slice(0, previewEnd) ?? '';
  const partial = Boolean(current && previewEnd < current.text.length);
  const exportPreview = current ? (
    <Modal title="导出预览" open onCancel={close} width={800} footer={[
      <Button key="cancel" onClick={close}>取消</Button>,
      <Button key="copy" onClick={copy}>复制内容</Button>,
      <Button key="download" type="primary" onClick={() => {
        if (!valid() || activePreview.current !== current) { rejectStale(); return; }
        try {
          downloadTextFile(current.job.filename, current.text, current.job.mime);
          message.success('文件已下载');
        } catch {
          message.error('下载失败，导出快照已保留，请重试或复制完整内容');
        }
      }}>下载文件</Button>,
    ]}>
      <dl style={{
        display: 'grid',
        gridTemplateColumns: 'max-content minmax(0, 1fr)',
        gap: '6px 12px',
        margin: 0,
        color: 'var(--text-secondary)',
        fontSize: 13,
      }}>
        <dt>文件</dt>
        <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{current.job.filename}</dd>
        <dt>格式</dt>
        <dd style={{ margin: 0 }}>{current.job.formatLabel}</dd>
        <dt>范围</dt>
        <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{current.job.scopeLabel}</dd>
      </dl>
      {partial ? <p role="status">预览仅显示部分内容；复制和下载保留完整导出内容。</p> : null}
      <textarea aria-label="导出内容" readOnly value={previewText}
        style={{ width: '100%', height: 360, marginTop: 12, fontFamily: 'monospace',
          background: 'var(--bg-surface)', color: 'var(--text-primary)' }} />
    </Modal>
  ) : null;
  return { openExportPreview, exportPreview };
}
