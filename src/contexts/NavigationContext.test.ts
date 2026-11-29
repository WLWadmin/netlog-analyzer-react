import React from 'react';
import { act, renderHook } from '@testing-library/react';
import type { NavigationIntent } from './NavigationContext';
import { NavigationProvider, useNavigation } from './NavigationContext';
import { bindLocalFileIdentity, getFileIdentity } from './fileIdentity';

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  React.createElement(NavigationProvider, null, children)
);

describe('NavigationIntent', () => {
  it('承载 Trace 证据定位字段', () => {
    const intent: NavigationIntent = {
      tab: 'evidence',
      fileType: 'trace',
      evidenceSource: 'trace',
      filters: { navigationKey: 'nav-1' },
      highlight: {
        factIds: ['task-1'],
        evidenceIds: ['trace:event:7'],
      },
    };

    expect(intent).toEqual(expect.objectContaining({
      fileType: 'trace',
      evidenceSource: 'trace',
    }));
  });

  it.each([
    ['fact', 'task-1'],
    ['evidence', 'trace:event:7'],
    ['navigation', 'nav-1'],
  ] as const)('支持滚动定位 Trace %s', (type, id) => {
    const intent: NavigationIntent = {
      tab: 'evidence',
      fileType: 'trace',
      scrollTo: { type, id },
    };

    expect(intent.scrollTo).toEqual({ type, id });
  });
});

describe('NavigationProvider', () => {
  it.each(['har', 'netlog'] as const)('removes first-visit temporary %s state without rolling back unrelated views', fileType => {
    const { result } = renderHook(() => useNavigation(), { wrapper });
    const har = { fileKey: 'H', fileRevision: 1 }, netlog = { fileKey: 'N', fileRevision: 1 };
    const key = fileType === 'har' ? 'H:1:har-requests' : 'N:1:events';
    act(() => {
      result.current.setFiles({ har, netlog });
      result.current.setLocation({ fileType: 'har', tab: 'summary', targetFile: har, label: '返回诊断' });
    });
    act(() => result.current.navigateTo({ fileType, tab: fileType === 'har' ? 'requests' : 'events' }));
    result.current.viewStates.set(key, { focusedIds: [7], sourceId: '7' });
    if (fileType === 'har') result.current.viewStates.set('H:1:har-page', { status: 'error', category: 'xhr' });
    result.current.viewStates.set('H:1:unrelated', { keyword: 'new HAR operation' });
    result.current.viewStates.set('N:1:unrelated', { page: 9 });
    act(() => result.current.consumeIntent(result.current.intent?.id));
    result.current.viewStates.set('H:1:unrelated', { keyword: 'new HAR operation' });
    result.current.viewStates.set('N:1:unrelated', { page: 9 });
    act(() => result.current.navigateBack());
    expect(result.current.viewStates.has(key)).toBe(false);
    expect(result.current.viewStates.has('H:1:har-page')).toBe(false);
    expect(result.current.viewStates.get('H:1:unrelated')).toEqual({ keyword: 'new HAR operation' });
    expect(result.current.viewStates.get('N:1:unrelated')).toEqual({ page: 9 });
    expect(result.current.intent).toMatchObject({ tab: 'summary', targetFile: har, restoring: true });
  });

  it('does not reinstate a target view from an expired file revision on a valid cross-source return', () => {
    const { result } = renderHook(() => useNavigation(), { wrapper });
    const har = { fileKey: 'H', fileRevision: 1 }, netlog = { fileKey: 'N', fileRevision: 1 };
    act(() => {
      result.current.setFiles({ har, netlog });
      result.current.setLocation({ fileType: 'har', tab: 'summary', targetFile: har, label: '返回诊断' });
    });
    result.current.viewStates.set('N:1:events', { sourceId: 'original' });
    act(() => result.current.navigateTo({ fileType: 'netlog', tab: 'events' }));
    result.current.viewStates.set('N:1:events', { sourceId: 'temporary' });
    act(() => result.current.consumeIntent(result.current.intent?.id));
    act(() => result.current.setFiles({ har, netlog: { ...netlog, fileRevision: 2 } }));
    result.current.viewStates.set('N:2:events', { sourceId: 'current' });
    act(() => result.current.navigateBack());
    expect(result.current.viewStates.has('N:1:events')).toBe(false);
    expect(result.current.viewStates.get('N:2:events')).toEqual({ sourceId: 'current' });
    expect(result.current.intent).toMatchObject({ tab: 'summary', targetFile: har });
  });

  it('same filenames/local IDs never alias, and captured handlers reject a previous revision', () => {
    const a = {}, b = {}, nextA = {};
    const file = new File([], 'same.json');
    bindLocalFileIdentity(a, file);
    bindLocalFileIdentity(b, new File([], 'same.json'));
    bindLocalFileIdentity(nextA, file);
    expect(getFileIdentity(a).fileKey).not.toBe(getFileIdentity(b).fileKey);
    expect(getFileIdentity(nextA)).toEqual({ ...getFileIdentity(a), fileRevision: 2 });
    const { result } = renderHook(() => useNavigation(), { wrapper });
    act(() => result.current.setFiles({ har: getFileIdentity(a), netlog: getFileIdentity(b) }));
    const oldHandler = result.current.navigateTo;
    act(() => oldHandler({ tab: 'requests', fileType: 'har', filters: { requestId: 7 } }));
    expect(result.current.intent?.targetFile).toEqual(getFileIdentity(a));
    act(() => result.current.setFiles({ har: getFileIdentity(nextA), netlog: getFileIdentity(b) }));
    expect(result.current.intent).toBeNull();
    act(() => oldHandler({ tab: 'requests', fileType: 'har', filters: { requestId: 7 } }));
    expect(result.current.intent).toBeNull();
    expect(result.current.navigationError).toMatch(/失效/);
    act(() => result.current.navigateTo({ tab: 'requests', fileType: 'har', targetFile: getFileIdentity(a), filters: { requestId: 7 } }));
    expect(result.current.intent).toBeNull();
    act(() => result.current.navigateTo({ tab: 'requests', fileType: 'netlog', filters: { requestId: 7 } }));
    expect(result.current.intent?.targetFile).toEqual(getFileIdentity(b));
  });

  it('restores the targeted view while preserving unrelated source operations, and refuses an expired return', () => {
    const { result } = renderHook(() => useNavigation(), { wrapper });
    const har = { fileKey: 'H', fileRevision: 1 }, netlog = { fileKey: 'N', fileRevision: 1 };
    act(() => {
      result.current.setFiles({ har, netlog });
      result.current.setLocation({ fileType: 'har', tab: 'requests', targetFile: har, label: '返回筛选' });
    });
    result.current.viewStates.set('H:1:requests', { keyword: 'old', sort: 'duration', time: [10, 20] });
    result.current.viewStates.set('N:1:events', { page: 2 });
    act(() => result.current.navigateTo({ fileType: 'netlog', tab: 'expert', scrollTo: { type: 'event', id: 7 } }));
    result.current.viewStates.set('N:1:events', { page: 3 });
    act(() => result.current.consumeIntent(result.current.intent?.id));
    result.current.viewStates.set('N:1:requests', { keyword: 'unrelated operation' });
    act(() => result.current.navigateBack());
    expect(result.current.viewStates.get('H:1:requests')).toEqual({ keyword: 'old', sort: 'duration', time: [10, 20] });
    expect(result.current.viewStates.get('N:1:events')).toEqual({ page: 2 });
    expect(result.current.viewStates.get('N:1:requests')).toEqual({ keyword: 'unrelated operation' });
    act(() => result.current.navigateTo({ fileType: 'netlog', tab: 'expert' }));
    act(() => result.current.setFiles({ har: { ...har, fileRevision: 2 }, netlog }));
    const before = result.current.intent;
    act(() => result.current.navigateBack());
    expect(result.current.intent).toBe(before);
    expect(result.current.navigationError).toMatch(/返回.*失效/);
  });
  it('旧消费者不能清除更新的导航事务', () => {
    const { result } = renderHook(() => useNavigation(), { wrapper });

    act(() => result.current.navigateTo({ tab: 'requests', fileType: 'netlog' }));
    const oldIntentId = result.current.intent?.id;
    act(() => result.current.navigateTo({ tab: 'expert', fileType: 'netlog' }));
    const latestIntentId = result.current.intent?.id;
    act(() => result.current.consumeIntent(oldIntentId));

    expect(result.current.intent?.id).toBe(latestIntentId);
    expect(result.current.intent?.tab).toBe('expert');
  });

  it('返回栈最多保留十个来源位置', () => {
    const { result } = renderHook(() => useNavigation(), { wrapper });

    for (let index = 0; index < 12; index += 1) {
      act(() => result.current.navigateTo({
        tab: 'expert',
        fileType: 'netlog',
        returnTo: {
          label: `返回请求 #${index}`,
          tab: 'requests',
          fileType: 'netlog',
          filters: { requestId: index },
        },
      }));
    }

    expect(result.current.historyDepth).toBe(10);
    expect(result.current.backLabel).toBe('返回请求 #11');
    act(() => result.current.navigateBack());
    expect(result.current.intent).toMatchObject({
      tab: 'requests',
      filters: { requestId: 11 },
    });
    expect(result.current.historyDepth).toBe(9);
  });

  it('切换分析会话会递增 revision 并清除旧意图与返回位置', () => {
    const { result } = renderHook(() => useNavigation(), { wrapper });

    act(() => result.current.navigateTo({
      tab: 'expert',
      fileType: 'netlog',
      returnTo: {
        label: '返回请求 #7',
        tab: 'requests',
        fileType: 'netlog',
        filters: { requestId: 7 },
      },
    }));
    const previousRevision = result.current.revision;
    act(() => result.current.resetNavigation());

    expect(result.current.revision).toBe(previousRevision + 1);
    expect(result.current.intent).toBeNull();
    expect(result.current.historyDepth).toBe(0);
  });
});
