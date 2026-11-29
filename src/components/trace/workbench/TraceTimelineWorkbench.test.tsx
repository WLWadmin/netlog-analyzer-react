import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { TraceDiagnosis } from '../../../diagnosis/trace';
import { TraceWorkbenchClient } from '../../../workbench/client';
import {
  WORKBENCH_SCHEMA_VERSION,
  type WorkbenchRequest,
  type WorkbenchResponse,
} from '../../../workbench/protocol';
import TraceTimelineWorkbench, {
  subscribeToSelectedEventChanges,
} from './TraceTimelineWorkbench';
import { TimelineInteractionStore } from '../../../workbench/timelineInteractionStore';

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: jest.fn().mockReturnValue({
      matches: true,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }),
  });
});

const diagnosis: TraceDiagnosis = {
  id: 'diagnosis-1',
  ruleId: 'R1',
  category: 'rendering',
  severity: 'warning',
  score: 70,
  title: 'Forced Reflow 观察',
  conclusion: 'Trace 记录到同步布局线索。',
  confidence: 'observation',
  evidenceIds: ['trace:event:2'],
  counterEvidence: [],
  advice: [],
  factIds: [],
  limitations: [],
};

it('observes every selected event transition even when React would batch A to B to A', () => {
  const store = new TimelineInteractionStore({ startUs: 0, endUs: 100 });
  const selectedEvents: Array<string | undefined> = [];
  const unsubscribe = subscribeToSelectedEventChanges(
    store,
    selectedEventId => selectedEvents.push(selectedEventId),
  );

  store.selectEvent('A');
  store.selectEvent('B');
  store.selectEvent('A');

  expect(selectedEvents).toEqual(['A', 'B', 'A']);
  unsubscribe();
});

async function createClient(
  missingNetwork = false,
  viewportFailures = 0,
  selectionFailures = 0,
  screenshotCount = 0,
  detailGate?: Promise<void>,
) {
  const close = jest.fn();
  let viewportCount = 0;
  let selectionCount = 0;
  const dispatch = jest.fn(async (request: WorkbenchRequest): Promise<WorkbenchResponse> => {
    const session = {
      sessionId: 'session-1',
      sessionRevision: 1,
    };
    if (request.type === 'create-session') {
      return {
        type: 'session-created',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        session: {
          ...session,
          state: missingNetwork ? 'degraded' : 'ready',
          source: {
            sourceId: 'source',
            parserId: 'trace',
            fingerprint: 'trace:1:3',
          },
          capabilities: [
            'timeline-events',
            'event-detail',
            'raw-evidence',
            'rendering',
            'interactions',
            'frames',
            'screenshots',
            ...(missingNetwork ? [] : ['network' as const]),
          ],
          missingCapabilities: missingNetwork
            ? [{ capability: 'network' as const, reason: 'Trace 未包含网络事件' }]
            : [],
          range: { startUs: 0, endUs: 1_000_000 },
          eventCount: 3,
          trackEventCounts: {
            rendering: 1,
            ...(missingNetwork ? {} : { network: 1 }),
          },
          screenshotCount,
        },
      };
    }
    if (request.type === 'query-viewport') {
      viewportCount += 1;
      if (viewportCount <= viewportFailures) {
        return {
          type: 'structured-error',
          schemaVersion: WORKBENCH_SCHEMA_VERSION,
          requestId: request.requestId,
          ...session,
          error: {
            code: 'query-timeout',
            message: '当前范围查询超时',
            recoverable: true,
          },
        };
      }
      return {
        type: 'viewport-result',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        range: request.range,
        events: [{
          id: 'trace:timeline:2',
          trackId: 'rendering',
          startUs: 400_000,
          durationUs: 20_000,
          depth: 0,
          category: 'rendering',
          name: 'Layout',
        }],
        truncation: { truncated: false, returnedCount: 1, totalMatched: 1 },
      };
    }
    if (request.type === 'query-selection') {
      selectionCount += 1;
      if (selectionCount <= selectionFailures) {
        return {
          type: 'structured-error',
          schemaVersion: WORKBENCH_SCHEMA_VERSION,
          requestId: request.requestId,
          ...session,
          error: {
            code: 'query-timeout',
            message: '选区查询超时',
            recoverable: true,
          },
        };
      }
      return {
        type: 'selection-result',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        range: request.range,
        matchedCount: 1,
        trackCounts: { rendering: 1 },
        statusCounts: { warning: 1 },
        truncation: { truncated: false, countedCount: 1, totalMatched: 1 },
      };
    }
    if (request.type === 'query-event-detail') {
      await detailGate;
      return {
        type: 'event-detail-result',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        detail: {
          id: request.eventId,
          trackId: 'rendering',
          startUs: 400_000,
          durationUs: 20_000,
          depth: 0,
          category: 'rendering',
          name: 'Layout',
          childIds: [],
          evidenceIds: ['trace:event:2'],
        },
      };
    }
    if (request.type === 'query-evidence') {
      return {
        type: 'evidence-result',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        evidence: {
          evidenceId: request.evidenceId,
          name: 'Layout',
          timestampUs: 400_000,
        },
      };
    }
    if (request.type === 'query-screenshot-index') {
      return {
        type: 'screenshot-index-result',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        screenshots: [
          { screenshotId: 'shot-0', evidenceId: 'trace:event:0', timestampUs: 0, encodedBytes: 4, decodedBytes: 64 },
          { screenshotId: 'shot-1', evidenceId: 'trace:event:1', timestampUs: 400_000, encodedBytes: 4, decodedBytes: 64 },
        ].slice(0, screenshotCount),
        rejectedCount: 0,
      };
    }
    if (request.type === 'query-screenshot') {
      return {
        type: 'screenshot-result',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        screenshot: {
          screenshotId: request.screenshotId,
          mimeType: 'image/jpeg',
          bytes: new Uint8Array([1, 2, 3, 4]),
        },
      };
    }
    if (request.type === 'release-session') {
      return {
        type: 'session-released',
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        requestId: request.requestId,
        ...session,
        releasedRequestCount: 0,
        revokedBlobUrlCount: 0,
        releasedBufferCount: 0,
      };
    }
    throw new Error(`Unexpected request ${request.type}`);
  });
  const client = new TraceWorkbenchClient({
    sourceId: 'source',
    parserId: 'trace',
    fingerprint: 'trace:1:3',
  }, { dispatch, close });
  await client.createSession();
  return { client, close, dispatch };
}

describe('TraceTimelineWorkbench', () => {
  beforeEach(() => {
    URL.createObjectURL = jest.fn(() => 'blob:timeline-shot');
    URL.revokeObjectURL = jest.fn();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: jest.fn(),
      fillRect: jest.fn(),
      strokeRect: jest.fn(),
      fillText: jest.fn(),
      setTransform: jest.fn(),
      beginPath: jest.fn(),
      rect: jest.fn(),
      fill: jest.fn(),
      moveTo: jest.fn(),
      lineTo: jest.fn(),
      stroke: jest.fn(),
      set fillStyle(_value: string | CanvasGradient | CanvasPattern) {},
      set strokeStyle(_value: string | CanvasGradient | CanvasPattern) {},
      set lineWidth(_value: number) {},
      set font(_value: string) {},
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
    delete process.env.REACT_APP_ENABLE_TRACE_WORKBENCH;
    delete process.env.REACT_APP_ENABLE_TRACE_TIMELINE;
    delete process.env.REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS;
    delete process.env.REACT_APP_ENABLE_TRACE_CROSS_SOURCE;
    delete process.env.REACT_APP_ENABLE_TRACE_STAGE5;
    delete process.env.REACT_APP_ENABLE_TRACE_STAGE6;
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('renders the Timeline MVP and navigates diagnosis to event and evidence', async () => {
    const { client, close, dispatch } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[diagnosis]} />);

    expect(screen.getByRole('heading', { name: 'Performance Timeline' })).not.toBeNull();
    expect(await screen.findByText(/当前稳定范围内返回 1 个事件/)).not.toBeNull();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'query-viewport',
      balanceByTrack: true,
    }));

    const trigger = screen.getByRole('button', { name: '定位诊断：Forced Reflow 观察' });
    const focus = jest.spyOn(trigger, 'focus');
    trigger.focus();
    focus.mockClear();
    fireEvent.click(trigger);
    expect(await screen.findByText(/事件详情 · Layout/)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看原始证据白名单详情' }));
    expect(await screen.findByText(/证据 · Layout/)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回先前视口' }));
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '关闭工作台' }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it('hides unavailable tracks and displays the capability reason', async () => {
    const { client } = await createClient(true);
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);

    expect(await screen.findByText(/网络：当前 Trace 未提供该类数据/)).not.toBeNull();
    expect(screen.queryByRole('button', { name: '折叠 Network' })).toBeNull();
    expect(screen.getByText('窄屏事件列表')).not.toBeNull();
  });

  it('distinguishes hidden tracks from a genuinely empty Worker range', async () => {
    const { client } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);

    fireEvent.click(screen.getByRole('button', { name: '隐藏 Rendering' }));
    fireEvent.click(screen.getByRole('button', { name: '隐藏 Network' }));

    expect(screen.getByText('当前没有展开且可见的时间轴轨道。')).not.toBeNull();
    expect(screen.queryByText('当前范围没有匹配事件。')).toBeNull();
    expect(screen.queryByRole('button', { name: '返回全局范围' })).toBeNull();
  });

  it('discards a pending detail response after the Timeline selection changes', async () => {
    let releaseDetail: (() => void) | undefined;
    const detailGate = new Promise<void>(resolve => {
      releaseDetail = resolve;
    });
    const { client } = await createClient(false, 0, 0, 0, detailGate);
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    const eventButton = await screen.findByRole('button', { name: 'Layout · 400.00 ms' });

    fireEvent.click(eventButton);
    fireEvent.keyDown(screen.getByRole('application', { name: 'Timeline 画布' }), {
      key: 'ArrowRight',
    });
    await act(async () => {
      releaseDetail?.();
      await detailGate;
      await Promise.resolve();
    });

    expect(screen.queryByText(/事件详情 · Layout/)).toBeNull();
  });

  it('does not repaint or query the viewport when hovering in the mounted workbench', async () => {
    const { client, dispatch } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    const canvas = screen.getByRole('application', { name: /Timeline 画布/ }) as HTMLCanvasElement;
    jest.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 140,
      width: 900, height: 140, toJSON: () => ({}),
    });
    const context = canvas.getContext('2d')!;
    const drawCount = jest.mocked(context.clearRect).mock.calls.length;
    const queryCount = dispatch.mock.calls.length;

    fireEvent.mouseMove(canvas, { clientX: 435, clientY: 106 });
    expect(screen.getByText('当前悬浮 Layout')).not.toBeNull();
    fireEvent.mouseMove(canvas, { clientX: 700, clientY: 106 });
    expect(screen.getByText('尚未选择事件')).not.toBeNull();
    expect(context.clearRect).toHaveBeenCalledTimes(drawCount);
    expect(dispatch).toHaveBeenCalledTimes(queryCount);
  });

  it('queries and displays a brush selection without replacing event selection', async () => {
    const { client, dispatch } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);

    const canvas = screen.getByRole('application', { name: /Timeline 画布/ });
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    fireEvent.keyDown(canvas, { key: 'ArrowRight', shiftKey: true });

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'query-selection',
        range: expect.objectContaining({ startUs: expect.any(Number) }),
      }),
    ));
    expect(await screen.findByText(/选区匹配 1 个事件/)).not.toBeNull();
    expect(screen.getAllByText(/已选择 Layout/)).toHaveLength(2);
  });

  it('keeps a structured selection error local to the detail region', async () => {
    const { client } = await createClient(false, 0, 1);
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);

    const canvas = screen.getByRole('application', { name: /Timeline 画布/ });
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    fireEvent.keyDown(canvas, { key: 'ArrowRight', shiftKey: true });

    expect(await screen.findByText(/选区统计失败/)).not.toBeNull();
    expect(screen.queryByText(/当前范围更新失败/)).toBeNull();
  });

  it('saves and restores history for an ordinary event detail', async () => {
    const { client } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    const eventButton = await screen.findByRole('button', { name: 'Layout · 400.00 ms' });
    const focus = jest.spyOn(eventButton, 'focus');
    eventButton.focus();
    focus.mockClear();

    expect(screen.queryByRole('button', { name: '返回先前视口' })).toBeNull();
    fireEvent.click(eventButton);
    expect(await screen.findByText(/事件详情 · Layout/)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回先前视口' }));

    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: '返回先前视口' })).toBeNull();

    focus.mockClear();
    fireEvent.click(eventButton);
    const detailRegion = await screen.findByRole('dialog', { name: '分析详情' });
    await waitFor(() => expect(detailRegion).toHaveFocus());
    fireEvent.keyDown(detailRegion, { key: 'Escape' });
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: '关闭分析详情' })).toBeNull();
  });

  it('hides stale event facts with expert analysis enabled and fully closes nested history', async () => {
    process.env.REACT_APP_ENABLE_TRACE_WORKBENCH = '1';
    process.env.REACT_APP_ENABLE_TRACE_TIMELINE = '1';
    process.env.REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS = '1';
    const { client } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    const eventButton = await screen.findByRole('button', { name: 'Layout · 400.00 ms' });
    const focus = jest.spyOn(eventButton, 'focus');

    eventButton.focus();
    focus.mockClear();
    fireEvent.click(eventButton);
    expect(await screen.findByText(/事件详情 · Layout/)).not.toBeNull();

    fireEvent.click(eventButton);
    expect(await screen.findByRole('dialog', { name: '分析详情' })).toHaveClass('is-open');
    fireEvent.click(screen.getByRole('button', { name: '关闭分析详情' }));

    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/事件详情 · Layout/)).toBeNull();
    expect(screen.queryByRole('dialog', { name: '分析详情' })).toBeNull();
    expect(screen.getByRole('tablist', { name: '分析视图' })).toBeInTheDocument();
  });

  it('allows a replacement client session to open details after the old session closes', async () => {
    const first = await createClient();
    const second = await createClient();
    const { rerender } = render(
      <TraceTimelineWorkbench client={first.client} diagnoses={[]} />,
    );
    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    fireEvent.click(screen.getByRole('button', { name: '关闭工作台' }));
    await screen.findByRole('heading', { name: '分析工作台资源已释放' });

    rerender(<TraceTimelineWorkbench client={second.client} diagnoses={[]} />);
    const eventButton = await screen.findByRole('button', { name: 'Layout · 400.00 ms' });
    fireEvent.click(eventButton);
    expect(await screen.findByText(/事件详情 · Layout/)).not.toBeNull();
  });

  it('does not announce loading for a viewport query that settles within 300ms', async () => {
    const { client } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);

    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    expect(screen.queryByText(/正在更新当前范围/)).toBeNull();
  });

  it('retries the same viewport after a recoverable query error', async () => {
    const { client, dispatch } = await createClient(false, 1);
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);

    const retry = await screen.findByRole('button', { name: '重试当前范围' });
    fireEvent.click(retry);

    expect(await screen.findByText(/当前稳定范围内返回 1 个事件/)).not.toBeNull();
    expect(dispatch.mock.calls
      .map(([request]) => request)
      .filter(request => request.type === 'query-viewport')).toHaveLength(2);
  });

  it('shows fatal Worker recovery guidance without a main-thread fallback', async () => {
    const { client } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);

    act(() => client.fail());

    expect(await screen.findByText(/不会自动回退到主线程解析/)).not.toBeNull();
  });

  it('defers Stage 6 expert panels until the user expands them', async () => {
    process.env.REACT_APP_ENABLE_TRACE_WORKBENCH = '1';
    process.env.REACT_APP_ENABLE_TRACE_TIMELINE = '1';
    process.env.REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS = '1';
    process.env.REACT_APP_ENABLE_TRACE_CROSS_SOURCE = '1';
    process.env.REACT_APP_ENABLE_TRACE_STAGE5 = '1';
    process.env.REACT_APP_ENABLE_TRACE_STAGE6 = '1';
    const { client, dispatch } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);

    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    expect(screen.getByRole('button', { name: '展开高级分析' }).getAttribute('aria-expanded'))
      .toBe('false');
    expect(screen.queryByText('声明式自定义查询')).toBeNull();
    expect(screen.queryByText('受控临时轨道')).toBeNull();
    expect(dispatch.mock.calls.map(([request]) => request.type)).not.toEqual(
      expect.arrayContaining([
        'query-advanced-analysis',
        'query-custom-events',
        'install-track-plugin',
        'query-track-plugin',
      ]),
    );
  });

  it('keeps a plugin projection selected while querying its source event detail', async () => {
    process.env.REACT_APP_ENABLE_TRACE_WORKBENCH = '1';
    process.env.REACT_APP_ENABLE_TRACE_TIMELINE = '1';
    process.env.REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS = '1';
    process.env.REACT_APP_ENABLE_TRACE_CROSS_SOURCE = '1';
    process.env.REACT_APP_ENABLE_TRACE_STAGE5 = '1';
    process.env.REACT_APP_ENABLE_TRACE_STAGE6 = '1';
    const { client } = await createClient();
    const install = jest.spyOn(client, 'installTrackPlugin').mockResolvedValue({
      type: 'track-plugin-result',
      operation: 'installed',
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      requestId: 'plugin-install',
      sessionId: 'session-1',
      sessionRevision: 1,
      plugin: {
        pluginId: 'layout-watch',
        label: 'Layout Watch',
        trackId: 'plugin:layout-watch',
      },
      range: { startUs: 0, endUs: 1_000_000 },
      projectedEvents: [{
        eventId: 'plugin:layout-watch:trace:timeline:99',
        sourceEventId: 'trace:timeline:99',
        evidenceIds: ['trace:event:99'],
        trackId: 'plugin:layout-watch',
        category: 'rendering',
        name: 'Plugin Layout',
        startUs: 500_000,
        durationUs: 10_000,
      }],
      evidenceIds: ['trace:event:99'],
      limitations: [],
      truncation: { truncated: false, returnedCount: 1, totalMatched: 1 },
    });
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);

    fireEvent.click(screen.getByRole('button', { name: '展开高级分析' }));
    fireEvent.click(screen.getByRole('button', { name: '临时轨道' }));
    fireEvent.change(screen.getByLabelText('插件 ID'), {
      target: { value: 'layout-watch' },
    });
    fireEvent.change(screen.getByLabelText('插件名称'), {
      target: { value: 'Layout Watch' },
    });
    fireEvent.click(screen.getByRole('button', { name: '添加临时轨道' }));
    const pluginEvent = await screen.findByRole('button', {
      name: /Plugin Layout，开始 500.00 毫秒/,
    });
    expect(install).toHaveBeenCalledWith(
      { startUs: 0, endUs: 1_000_000 },
      expect.objectContaining({ pluginId: 'layout-watch' }),
    );

    fireEvent.click(pluginEvent);
    fireEvent.keyDown(screen.getByRole('application', { name: 'Timeline 画布' }), {
      key: 'Enter',
    });

    expect(await screen.findByText(/事件详情 · Layout/)).not.toBeNull();
    expect(screen.getAllByText(/已选择 Plugin Layout/).length).toBeGreaterThan(0);
  });

  it('does not render or request Stage 6 query and plugin UI when the flag is off', async () => {
    delete process.env.REACT_APP_ENABLE_TRACE_STAGE6;
    const { client, dispatch } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);

    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    expect(screen.queryByText('声明式自定义查询')).toBeNull();
    expect(screen.queryByText('受控临时轨道')).toBeNull();
    expect(dispatch.mock.calls.map(([request]) => request.type)).not.toEqual(
      expect.arrayContaining([
        'query-custom-events',
        'install-track-plugin',
        'query-track-plugin',
      ]),
    );
  });

  it('queries only the selected topic and preserves custom query drafts across switches', async () => {
    process.env.REACT_APP_ENABLE_TRACE_WORKBENCH = '1';
    process.env.REACT_APP_ENABLE_TRACE_TIMELINE = '1';
    process.env.REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS = '1';
    process.env.REACT_APP_ENABLE_TRACE_CROSS_SOURCE = '1';
    process.env.REACT_APP_ENABLE_TRACE_STAGE5 = '1';
    process.env.REACT_APP_ENABLE_TRACE_STAGE6 = '1';
    const { client, dispatch } = await createClient();
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    fireEvent.click(screen.getByRole('button', { name: '展开高级分析' }));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'query-advanced-analysis', capability: 'layout-shifts' }),
    ));
    expect(screen.getByRole('button', { name: '布局偏移' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/当前分析可见时间窗口/)).not.toBeNull();
    expect(dispatch.mock.calls.flatMap(([request]) => (
      request.type === 'query-advanced-analysis' ? [request.capability] : []
    ))).toEqual(['layout-shifts']);
    fireEvent.click(screen.getByRole('button', { name: '内存' }));
    expect(screen.getByRole('button', { name: '内存' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '布局偏移' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('heading', { name: '布局偏移详情' })).toBeNull();
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'query-advanced-analysis', capability: 'memory-trend' }),
    ));
    fireEvent.click(screen.getByRole('button', { name: '自定义查询' }));
    const input = screen.getByDisplayValue('Task');
    fireEvent.change(input, { target: { value: 'Layout' } });
    fireEvent.click(screen.getByRole('button', { name: '临时轨道' }));
    expect(screen.getByRole('heading', { name: '受控临时轨道' })).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起高级分析' }));
    expect(screen.queryByRole('heading', { name: '受控临时轨道' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开高级分析' }));
    fireEvent.click(screen.getByRole('button', { name: '自定义查询' }));
    expect(screen.getByDisplayValue('Layout')).not.toBeNull();
  });

  it('synchronizes screenshot selection and Timeline cursor in both directions', async () => {
    const { client, dispatch } = await createClient(false, 0, 0, 2);
    render(<TraceTimelineWorkbench client={client} diagnoses={[diagnosis]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    fireEvent.click(screen.getByRole('button', { name: '展开截图胶片' }));
    await screen.findByRole('button', { name: '查看录制截图，时间 0.40 秒' });

    fireEvent.click(screen.getByRole('button', { name: '定位诊断：Forced Reflow 观察' }));
    expect(await screen.findByText('0.40 秒')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '查看录制截图，时间 0.00 秒' }));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'query-selection',
      range: { startUs: 0, endUs: 10_000 },
    })));
  });

  it('releases Filmstrip Blob URLs as soon as workbench closing starts', async () => {
    const { client } = await createClient(false, 0, 0, 2);
    render(<TraceTimelineWorkbench client={client} diagnoses={[]} />);
    await screen.findByText(/当前稳定范围内返回 1 个事件/);
    fireEvent.click(screen.getByRole('button', { name: '展开截图胶片' }));
    await screen.findByAltText('当前录制截图，时间 0.00 秒');

    fireEvent.click(screen.getByRole('button', { name: '关闭工作台' }));

    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: '截图播放控制' })).toBeNull();
  });
});
