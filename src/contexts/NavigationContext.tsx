import React, { createContext, useContext, useState, useCallback, useRef, useLayoutEffect } from 'react';
import { sameFileIdentity, type FileIdentity } from './fileIdentity';

// ============================================================
// 导航意图类型定义
// ============================================================

export interface NavigationFilters {
  /** 搜索关键词 */
  keyword?: string;
  /** 域名 / host */
  host?: string;
  /** 错误码 */
  errorCode?: string;
  /** 仅显示错误 */
  errorOnly?: boolean;
  /** source id */
  sourceId?: string;
  /** source chain root id */
  sourceChainId?: string;
  /** 来源类型 */
  sourceType?: string;
  /** 事件类型 */
  eventType?: string;
  /** 参数字段 */
  paramField?: string;
  /** 阶段 */
  phase?: string;
  /** 状态 */
  status?: string;
  /** 协议 */
  protocol?: string;
  /** 路径 */
  path?: string;
  /** URL 路径 */
  url?: string;
  /** 方法 */
  method?: string;
  /** worker */
  worker?: string;
  /** 级别 */
  level?: string;
  /** 最小耗时 */
  durationMin?: number;
  /** 最大耗时 */
  durationMax?: number;
  /** 请求 ID */
  requestId?: number;
  /** 请求 ID 列表 */
  requestIds?: number[];
  /** Trace 导航上下文 key */
  navigationKey?: string;
}

export interface NavigationHighlight {
  requestIds?: number[];
  sourceIds?: number[];
  hosts?: string[];
  urls?: string[];
  /** Trace 事实 ID */
  factIds?: string[];
  /** Trace 原始证据 ID */
  evidenceIds?: string[];
}

export interface NavigationScrollTo {
  type: 'request' | 'event' | 'log' | 'group' | 'host' | 'fact' | 'evidence' | 'navigation';
  id: string | number;
}

export interface NavigationDestination {
  /** Exact file revision owning the original request/source/event ID. */
  targetFile?: FileIdentity;
  /** 目标 tab key */
  tab: string;
  /** 目标文件类型（用于 HAR / NetLog 间避免跳错） */
  fileType?: 'har' | 'netlog' | 'log' | 'trace';
  /** 证据来源（联合诊断时用于区分证据来自 HAR 还是 NetLog） */
  evidenceSource?: 'har' | 'netlog' | 'trace';
  /** 跳转来源描述 */
  source?: string;
  /** 跳转原因描述 */
  reason?: string;
  /** 搜索 / 过滤条件 */
  filters?: NavigationFilters;
  /** 高亮目标 */
  highlight?: NavigationHighlight;
  /** 滚动到指定条目 */
  scrollTo?: NavigationScrollTo;
}

export interface NavigationReturnTarget extends NavigationDestination {
  /** 返回入口的可见名称 */
  label: string;
}

export interface NavigationIntent extends NavigationDestination {
  /** 深入证据后可恢复的来源位置 */
  returnTo?: NavigationReturnTarget;
}

export interface ResolvedNavigationIntent extends NavigationIntent {
  restoring?: boolean;
  /** 递增 ID，确保多次跳转同一目标也能触发 effect */
  id: number;
  /** 当前分析会话修订号；切换文件后旧意图立即失效 */
  revision: number;
}

interface NavigationContextType {
  setFiles: (files: Partial<Record<NonNullable<NavigationDestination['fileType']>, FileIdentity>>) => void;
  setLocation: (location: NavigationReturnTarget) => void;
  navigationError?: string;
  viewStates: Map<string, Record<string, unknown>>;
  /** Synchronous guards also reject callbacks before React renders a reset/release. */
  isCurrentRevision: (revision: number) => boolean;
  isFileCurrent: (file: FileIdentity) => boolean;
  /** 当前导航意图（消费前有效） */
  intent: ResolvedNavigationIntent | null;
  /** 发起一次导航 */
  navigateTo: (intent: NavigationIntent) => void;
  /** 消费导航意图（各 tab 用完后调用） */
  consumeIntent: (intentId?: number) => void;
  /** 返回最近一个来源位置 */
  navigateBack: () => void;
  /** 返回栈深度 */
  historyDepth: number;
  /** 最近返回入口名称 */
  backLabel?: string;
  /** 当前分析会话修订号 */
  revision: number;
  /** 切换文件或重置时使全部旧导航失效 */
  resetNavigation: () => void;
}

const NavigationContext = createContext<NavigationContextType>({
  setFiles: () => {},
  setLocation: () => {},
  viewStates: new Map(),
  isCurrentRevision: () => true,
  isFileCurrent: () => true,
  intent: null,
  navigateTo: () => {},
  consumeIntent: () => {},
  navigateBack: () => {},
  historyDepth: 0,
  revision: 0,
  resetNavigation: () => {},
});

/** Route a relationship's evidence to its original mounted owner. View state
 * remains local to the relationship, never rebound to two same-type files. */
export const RelationshipNavigationBridge: React.FC<{
  navigateTo: (intent: NavigationIntent) => void;
  children: React.ReactNode;
}> = ({ navigateTo, children }) => {
  const local = useNavigation();
  return <NavigationContext.Provider value={{ ...local, navigateTo }}>{children}</NavigationContext.Provider>;
};

const MAX_RETURN_HISTORY = 10;

function destinationViewKeys(destination: NavigationDestination): string[] {
  const file = destination.targetFile;
  if (!file) return [];
  const type = destination.fileType ?? destination.evidenceSource;
  const views = type === 'har' && destination.tab === 'requests' ? ['har-requests', 'har-page']
    : type === 'netlog' && destination.tab === 'requests' ? ['netlog-requests']
    : type === 'netlog' && ['events', 'expert', 'expert/events'].includes(destination.tab) ? ['events']
    : type === 'trace' && destination.tab === 'evidence' ? ['trace-evidence']
    : type === 'log' && destination.tab === 'raw' ? ['log-raw']
    : type === 'log' && destination.tab === 'flows' ? ['log-flows']
    : [];
  return views.map(view => `${file.fileKey}:${file.fileRevision}:${view}`);
}

export const NavigationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [intent, setIntent] = useState<ResolvedNavigationIntent | null>(null);
  const [revision, setRevision] = useState(0);
  const [historyDepth, setHistoryDepth] = useState(0);
  const idRef = useRef(0);
  const revisionRef = useRef(0);
  const historyRef = useRef<NavigationReturnTarget[]>([]);
  const snapshotsRef = useRef<Map<string, Record<string, unknown> | undefined>[]>([]);
  const viewStates = useRef(new Map<string, Record<string, unknown>>()).current;
  const [files, updateFiles] = useState<Partial<Record<NonNullable<NavigationDestination['fileType']>, FileIdentity>>>({});
  const filesRef = useRef(files);
  const registeredRef = useRef(false);
  const mountedRef = useRef(true);
  const isCurrentRevision = useCallback((captured: number) => mountedRef.current && captured === revisionRef.current, []);
  const isFileCurrent = useCallback((file: FileIdentity) => mountedRef.current
    && (!registeredRef.current || Object.values(filesRef.current).some(current => sameFileIdentity(current, file))), []);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      revisionRef.current += 1;
      filesRef.current = {};
      historyRef.current = [];
      snapshotsRef.current = [];
      viewStates.clear();
    };
  }, [viewStates]);
  const locationRef = useRef<NavigationReturnTarget | undefined>(undefined);
  const [navigationError, setNavigationError] = useState<string>();
  const setLocation = useCallback((location: NavigationReturnTarget) => {
    if (!isCurrentRevision(revision) || (location.targetFile && !isFileCurrent(location.targetFile))) return;
    locationRef.current = location;
  }, [revision, isCurrentRevision, isFileCurrent]);
  const setFiles = useCallback((next: typeof files) => {
    registeredRef.current = true;
    filesRef.current = next;
    updateFiles(next);
    // Remove only expired source revisions, leaving the other source intact.
    for (const key of viewStates.keys()) {
      if (!Object.values(next).some(file => file && key.startsWith(`${file.fileKey}:${file.fileRevision}:`))) viewStates.delete(key);
    }
    snapshotsRef.current.forEach(snapshot => {
      for (const key of snapshot.keys()) {
        if (!Object.values(next).some(file => file && key.startsWith(`${file.fileKey}:${file.fileRevision}:`))) snapshot.delete(key);
      }
    });
    setIntent(current => current?.targetFile && !Object.values(next).some(file => sameFileIdentity(file, current.targetFile)) ? null : current);
  }, [viewStates]);

  const navigateTo = useCallback((newIntent: NavigationIntent) => {
    if (!isCurrentRevision(revision)) {
      if (mountedRef.current) setNavigationError('诊断会话已失效，请从当前文件重新定位。');
      return;
    }
    const type = newIntent.fileType ?? newIntent.evidenceSource ?? locationRef.current?.fileType;
    // Captured files deliberately preserve the owner of an old click handler.
    const targetFile = newIntent.targetFile ?? (type ? files[type] : undefined);
    if (targetFile && !sameFileIdentity(targetFile, type ? filesRef.current[type] : undefined)) {
      setNavigationError('证据所属文件或修订已失效，请从当前诊断重新定位。');
      return;
    }
    setNavigationError(undefined);
    const returnTo = newIntent.returnTo ?? locationRef.current;
    if (returnTo) {
      historyRef.current = [
        ...historyRef.current,
        { ...returnTo, targetFile: returnTo.targetFile ?? (returnTo.fileType ? files[returnTo.fileType] : undefined) },
      ].slice(-MAX_RETURN_HISTORY);
      // Snapshot only controls of the evidence destination, including absence.
      // A first visit must return to defaults; unrelated views are not rolled back.
      const snapshot = new Map<string, Record<string, unknown> | undefined>();
      destinationViewKeys({ ...newIntent, fileType: type, targetFile }).forEach(key => {
        const value = viewStates.get(key);
        snapshot.set(key, value ? { ...value } : undefined);
      });
      snapshotsRef.current = [...snapshotsRef.current, snapshot].slice(-MAX_RETURN_HISTORY);
      setHistoryDepth(historyRef.current.length);
    }
    idRef.current += 1;
    setIntent({ ...newIntent, targetFile, id: idRef.current, revision: revisionRef.current });
  }, [files, viewStates, revision, isCurrentRevision]);

  const consumeIntent = useCallback((intentId?: number) => {
    setIntent(current => (
      intentId === undefined || current?.id === intentId ? null : current
    ));
  }, []);

  const navigateBack = useCallback(() => {
    const target = historyRef.current[historyRef.current.length - 1];
    if (!target) return;
    historyRef.current = historyRef.current.slice(0, -1);
    const snapshot = snapshotsRef.current.pop();
    setHistoryDepth(historyRef.current.length);
    if (target.targetFile && !sameFileIdentity(target.targetFile, target.fileType ? filesRef.current[target.fileType] : undefined)) {
      setNavigationError('返回位置所属文件修订已失效。');
      return;
    }
    snapshot?.forEach((value, key) => {
      // Returning to a live source must not resurrect an expired destination.
      if (!Object.values(filesRef.current).some(file => file && key.startsWith(`${file.fileKey}:${file.fileRevision}:`))) return;
      if (value === undefined) viewStates.delete(key);
      else viewStates.set(key, value);
    });
    idRef.current += 1;
    setIntent({
      ...target,
      restoring: true,
      id: idRef.current,
      revision: revisionRef.current,
    });
  }, [viewStates]);

  const resetNavigation = useCallback(() => {
    revisionRef.current += 1;
    registeredRef.current = true;
    filesRef.current = {};
    updateFiles({});
    locationRef.current = undefined;
    historyRef.current = [];
    snapshotsRef.current = [];
    viewStates.clear();
    setNavigationError(undefined);
    setRevision(revisionRef.current);
    setHistoryDepth(0);
    setIntent(null);
  }, [viewStates]);

  const backLabel = historyRef.current[historyRef.current.length - 1]?.label;

  return (
    <NavigationContext.Provider value={{
      setFiles, setLocation, navigationError, viewStates, isCurrentRevision, isFileCurrent,
      intent,
      navigateTo,
      consumeIntent,
      navigateBack,
      historyDepth,
      backLabel,
      revision,
      resetNavigation,
    }}>
      {children}
    </NavigationContext.Provider>
  );
};

export const useNavigation = () => useContext(NavigationContext);

export default NavigationContext;
