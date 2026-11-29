import { useCallback, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons';
import type { FileType } from '../../utils/hashRouting';
import './resultWorkbenchShell.css';
import { WorkbenchDetailContext } from './WorkbenchDetail';
import FileFormatIcon from './FileFormatIcon';

export interface ResultWorkbenchNavItem {
  key: string;
  label: string;
  displayLabel?: string;
  icon: ReactNode;
  group: string;
  count?: ReactNode;
  status?: string;
}

interface ResultWorkbenchShellProps {
  parser: FileType;
  parserLabel: string;
  statusLabel: string;
  activeKey: string;
  items: ResultWorkbenchNavItem[];
  onChange: (key: string) => void;
  children: ReactNode;
  reliabilitySummary?: ReactNode;
}

const STORAGE_PREFIX = 'netlog-workbench-sidebar-collapsed-v1';

function storageKey(parser: FileType): string {
  return `${STORAGE_PREFIX}-${parser}`;
}

function readCollapsed(parser: FileType): boolean {
  try {
    return window.localStorage.getItem(storageKey(parser)) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(parser: FileType, collapsed: boolean): void {
  try {
    window.localStorage.setItem(storageKey(parser), collapsed ? '1' : '0');
  } catch {
    // Storage can be unavailable in restricted browser contexts; expanded remains the default.
  }
}

const ResultWorkbenchShell: React.FC<ResultWorkbenchShellProps> = ({
  parser,
  parserLabel,
  statusLabel,
  activeKey,
  items,
  onChange,
  children,
  reliabilitySummary,
}) => {
  const [collapsedByParser, setCollapsedByParser] = useState<Partial<Record<FileType, boolean>>>(
    () => ({ [parser]: readCollapsed(parser) }),
  );
  const collapsed = collapsedByParser[parser] ?? readCollapsed(parser);
  const activeItem = items.find(item => item.key === activeKey);
  const activeLabel = activeItem?.label ?? `${parserLabel} 分析内容`;
  const groups = Array.from(new Set(items.map(item => item.group)));
  const sidebarId = useId();
  const activeRegionId = useId();
  const [detailHost, setDetailHost] = useState<HTMLDivElement | null>(null);
  const [detailOwner, setDetailOwner] = useState<string | undefined>();
  const setDetailOpen = useCallback((id: string, open: boolean) => {
    setDetailOwner(previous => open ? id : previous === id ? undefined : previous);
  }, []);
  const detailSlot = useMemo(() => ({ host: detailHost, owner: detailOwner, setOpen: setDetailOpen }), [detailHost, detailOwner, setDetailOpen]);

  const toggleCollapsed = () => {
    const next = !collapsed;
    writeCollapsed(parser, next);
    setCollapsedByParser(previous => ({ ...previous, [parser]: next }));
  };

  return (
    <WorkbenchDetailContext.Provider value={detailSlot}>
    <section className={`result-workbench-shell${collapsed ? ' is-collapsed' : ''}${detailOwner ? ' has-detail' : ''}`} data-parser={parser}>
      <aside className="result-workbench-sidebar" id={sidebarId} aria-label={`${parserLabel} 分析导航`}>
        <div className="result-workbench-identity">
          <FileFormatIcon type={parser} />
          <span className="result-workbench-identity__copy">
            <strong>{parserLabel}</strong>
            <small>{statusLabel}</small>
          </span>
          <button
            type="button"
            className="result-workbench-toggle"
            aria-controls={sidebarId}
            aria-expanded={!collapsed}
            aria-label={collapsed ? '展开分析导航' : '收起分析导航'}
            title={collapsed ? '展开分析导航' : '收起分析导航'}
            onClick={toggleCollapsed}
          >
            {collapsed ? <MenuUnfoldOutlined aria-hidden="true" /> : <MenuFoldOutlined aria-hidden="true" />}
          </button>
        </div>

        {groups.map(group => (
          <div className="result-workbench-nav-group" key={group}>
            <div className="result-workbench-nav-label">{group}</div>
            <nav aria-label={group}>
              {items.filter(item => item.group === group).map(item => {
                const active = item.key === activeKey;
                const label = item.displayLabel ?? item.label;
                const statusId = item.status ? `${sidebarId}-${item.key}-status` : undefined;
                return (
                  <button
                    type="button"
                    key={item.key}
                    className={active ? 'is-active' : undefined}
                    aria-current={active ? 'page' : undefined}
                    aria-label={label}
                    aria-describedby={statusId}
                    title={collapsed ? [label, item.status].filter(Boolean).join(' · ') : item.status}
                    onClick={() => onChange(item.key)}
                  >
                    <span className="result-workbench-nav-icon" aria-hidden="true">{item.icon}</span>
                    <span className="result-workbench-nav-text">{label}</span>
                    {item.status ? (
                      <span className="result-workbench-nav-status" id={statusId}>{item.status}</span>
                    ) : item.count !== undefined ? (
                      <span className="result-workbench-nav-count">{item.count}</span>
                    ) : null}
                  </button>
                );
              })}
            </nav>
          </div>
        ))}
      </aside>

      <div className="result-workbench-main" role="region" aria-labelledby={activeRegionId}>
        <div className="result-workbench-main-header">
          <div className="result-workbench-breadcrumb">
            <span>{parserLabel}</span>
            <span aria-hidden="true">/</span>
            <span className="result-workbench-breadcrumb__current" id={activeRegionId}>
              {activeLabel}
            </span>
          </div>
          {reliabilitySummary}
        </div>
        {children}
      </div>
      <div ref={setDetailHost} className="result-workbench-detail-slot" />
    </section>
    </WorkbenchDetailContext.Provider>
  );
};

export default ResultWorkbenchShell;
