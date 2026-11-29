import { useLayoutEffect, useRef, type ReactNode, type MutableRefObject } from 'react';
import { ArrowLeftOutlined } from '@ant-design/icons';
import type { FileType } from '../../utils/hashRouting';
import FileFormatIcon from './FileFormatIcon';
import './resultNavigation.css';

export interface ResultFileOption {
  key: string;
  name: string;
  type: FileType;
  open: () => void;
  disabled?: boolean;
}

export interface ResultNavigationState {
  files: ResultFileOption[];
  currentKey: string;
  actions?: ReactNode;
}

function formatLabel(type: FileType): string {
  return type === 'log' ? 'Go' : type === 'netlog' ? 'NetLog' : type === 'trace' ? 'Trace' : 'HAR';
}

export default function ResultNavigation({ files, currentKey, actions, onHome, focusRequest }: ResultNavigationState & {
  onHome: () => void;
  focusRequest?: MutableRefObject<boolean>;
}) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  useLayoutEffect(() => {
    const button = buttons.current.get(currentKey);
    const list = button?.parentElement;
    if (!button || !list) return;
    const revealCurrentFile = () => {
      const tabBounds = button.getBoundingClientRect();
      const listBounds = list.getBoundingClientRect();
      if (tabBounds.left < listBounds.left) list.scrollLeft += tabBounds.left - listBounds.left;
      else if (tabBounds.right > listBounds.right) list.scrollLeft += tabBounds.right - listBounds.right;
    };
    revealCurrentFile();
    if (focusRequest?.current) {
      focusRequest.current = false;
      button.focus({ preventScroll: true });
    }
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(revealCurrentFile);
      observer.observe(list);
      return () => observer.disconnect();
    }
  }, [currentKey, focusRequest]);
  return <nav className="local-session-switcher result-navigation" aria-label="解析结果">
    <button type="button" aria-label="首页与文件任务" title="返回文件任务" onClick={onHome}>
      <span className="result-navigation__home-icon" aria-hidden="true"><ArrowLeftOutlined /></span>
      <span className="result-navigation__home-label">返回文件任务</span>
    </button>
    <nav className="result-file-list result-navigation__files" aria-label="已解析文件">
      {files.map((file, index) => {
        const current = file.key === currentKey;
        const duplicate = files.filter(other => other.name === file.name && other.type === file.type).length > 1;
        const identity = duplicate ? ` · 文件 ${index + 1}` : '';
        const label = `${file.name} · ${formatLabel(file.type)}${identity}`;
        return <button key={file.key} type="button" className="result-navigation__tab"
          data-file-key={file.key} ref={element => {
            if (element) buttons.current.set(file.key, element);
            else buttons.current.delete(file.key);
          }} aria-label={label} title={label}
          aria-current={current ? 'page' : undefined} disabled={file.disabled}
          onClick={event => {
            if (focusRequest) focusRequest.current = !current && document.activeElement === event.currentTarget;
            file.open();
          }}>
          <FileFormatIcon type={file.type} />
          <span className="result-navigation__tab-name">{file.name}</span>
          <span className="result-navigation__tab-format">{formatLabel(file.type)}{identity}</span>
        </button>;
      })}
    </nav>
    <div className="result-navigation__actions">{actions}</div>
  </nav>;
}
