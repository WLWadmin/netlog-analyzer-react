import { parseUploadedInput } from './parseUploadedInput';
import { fatalFileQuality } from '../parsers/shared/fileQuality';
import { parseLog } from '../parsers/netlog';
import { parseHar } from '../harParser';
import { parseLogFile } from '../logParser';
import {
  parseHarInWorker,
  parseLargeNetlogFileInWorker,
  parseLogInWorker,
  parseNetlogInWorker,
} from '../workers/workerClient';
import { cancelActiveTraceWorkerTask } from '../workers/traceWorkerRegistry';
import type { TraceAnalysisResult } from '../diagnosis/trace';
import { TraceWorkerError } from '../workers/traceWorkerTask';
import { isMonotonicProgress, progressRatio, type AnalysisProgress } from './analysisProgress';
import { ReadableStream as NodeReadableStream } from 'stream/web';

beforeAll(() => {
  Object.defineProperty(global, 'ReadableStream', {
    configurable: true,
    value: NodeReadableStream,
  });
});

jest.mock('../parsers/netlog', () => ({
  parseLog: jest.fn(),
}));

jest.mock('../harParser', () => ({
  parseHar: jest.fn(),
}));

jest.mock('../logParser', () => ({
  parseLogFile: jest.fn(),
}));

jest.mock('../workers/workerClient', () => ({
  parseHarInWorker: jest.fn(),
  parseLargeNetlogFileInWorker: jest.fn(),
  parseLogInWorker: jest.fn(),
  parseNetlogInWorker: jest.fn(),
}));

jest.mock('../workers/traceWorkerClient', () => ({
  inspectTraceUploadInWorker: jest.fn(),
}));

jest.mock('../workers/traceWorkerRegistry', () => ({
  cancelActiveTraceWorkerTask: jest.fn(),
}));

const inspectTraceUploadInWorkerMock = jest.requireMock('../workers/traceWorkerClient')
  .inspectTraceUploadInWorker as jest.Mock;

const parseLogMock = parseLog as jest.Mock;
const parseHarMock = parseHar as jest.Mock;
const parseLogFileMock = parseLogFile as jest.Mock;
const parseHarInWorkerMock = parseHarInWorker as jest.Mock;
const parseLargeNetlogFileInWorkerMock = parseLargeNetlogFileInWorker as jest.Mock;
const parseLogInWorkerMock = parseLogInWorker as jest.Mock;
const parseNetlogInWorkerMock = parseNetlogInWorker as jest.Mock;
const cancelActiveTraceWorkerTaskMock = cancelActiveTraceWorkerTask as jest.Mock;

describe('parseUploadedInput', () => {
  let consoleWarnSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.clearAllMocks();
    inspectTraceUploadInWorkerMock.mockReset();
    process.env.REACT_APP_ENABLE_TRACE_ANALYSIS = '1';
    window.localStorage.clear();
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
    delete process.env.REACT_APP_ENABLE_TRACE_ANALYSIS;
  });

  it('显式关闭 Trace 时普通 JSON 保持现有 NetLog 行为', async () => {
    process.env.REACT_APP_ENABLE_TRACE_ANALYSIS = '0';
    parseNetlogInWorkerMock.mockResolvedValue({
      events: [],
      result: { totalEvents: 0 },
      rawData: { events: [] },
    });

    const result = await parseUploadedInput({
      data: '{"events":[]}',
      fileTypeHint: 'netlog',
      useWorker: true,
    });

    expect(result.kind).toBe('netlog');
    expect(inspectTraceUploadInWorkerMock).not.toHaveBeenCalled();
  });

  it.each(['netlog', 'large-netlog', 'har', 'log'] as const)(
    '%s Worker progress belongs to the upload task and advances beyond validation',
    async format => {
      const parserId = format === 'har' ? 'har@1'
        : format === 'log' ? 'go-service-log@1' : 'chromium-netlog@1';
      const previous: AnalysisProgress = {
        taskId: 'upload-42', parserId, phase: 'validating', label: '正在验证结构',
        mode: 'indeterminate', phaseIndex: 1, phaseCount: 5, startedAt: 1, updatedAt: 2,
      };
      const workerProgress: AnalysisProgress = {
        ...previous, taskId: 'task-7-worker', phase: 'scanning-records',
        label: '正在扫描记录', phaseIndex: 2,
        mode: 'determinate', completed: 50, total: 100, unit: 'bytes',
      };
      const emit = (options: { onStructuredProgress?(progress: AnalysisProgress): void }) => {
        options.onStructuredProgress?.(workerProgress);
        return Promise.resolve({ events: [], result: { totalEvents: 0 } });
      };
      if (format === 'har') {
        parseHarInWorkerMock.mockImplementationOnce((_data, _repair, options) => emit(options));
      } else {
        const workerMock = format === 'netlog' ? parseNetlogInWorkerMock
          : format === 'large-netlog' ? parseLargeNetlogFileInWorkerMock : parseLogInWorkerMock;
        workerMock.mockImplementationOnce((_data, options) => emit(options));
      }
      const file = new File(['{}'], 'synthetic.json');
      if (format === 'large-netlog') {
        Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
      }
      const onStructuredProgress = jest.fn();
      await parseUploadedInput({
        data: format === 'log' ? 'synthetic log' : file,
        fileTypeHint: format === 'large-netlog' ? 'netlog' : format,
        useWorker: true, taskId: previous.taskId, onStructuredProgress,
      });
      expect(onStructuredProgress).toHaveBeenCalledWith({
        ...workerProgress, taskId: previous.taskId,
      });
      expect(isMonotonicProgress(previous, onStructuredProgress.mock.calls[0][0])).toBe(true);
      expect(workerProgress.taskId).toBe('task-7-worker');
    },
  );

  it('bounds same-stage Worker updates but immediately publishes final counts and stage changes', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const onStructuredProgress = jest.fn();
    const progress: AnalysisProgress = {
      taskId: 'worker-task', phase: 'scanning-records', label: '扫描',
      mode: 'determinate', phaseIndex: 2, phaseCount: 5,
      completed: 0, total: 100, unit: 'events', startedAt: 1, updatedAt: 2,
    };
    parseNetlogInWorkerMock.mockImplementationOnce((_data, options) => {
      for (let completed = 0; completed < 10; completed += 1) {
        clock.mockReturnValue(1_000 + completed * 100);
        options.onStructuredProgress({ ...progress, completed });
      }
      options.onStructuredProgress({ ...progress, completed: 100 });
      options.onStructuredProgress({
        ...progress, phase: 'building-facts', phaseIndex: 3, mode: 'indeterminate',
      });
      return Promise.resolve({ events: [], result: { totalEvents: 100 } });
    });
    try {
      await parseUploadedInput({
        data: { events: [] }, fileTypeHint: 'netlog', useWorker: true,
        taskId: 'upload-task', onStructuredProgress,
      });
      expect(onStructuredProgress.mock.calls.map(([item]) => item.completed)).toEqual([0, 5, 100, 0]);
      expect(onStructuredProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        taskId: 'upload-task', phase: 'building-facts',
      }));
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['HAR', 'har', '{"log":{"entries":[]}}'],
    ['NetLog', 'netlog', '{"events":[]}'],
    ['Log', 'log', 'line'],
  ])('开始新的 %s 上传会取消活动 Trace', async (_label, hint, data) => {
    if (hint === 'har') {
      parseHarInWorkerMock.mockResolvedValue({ result: { totalRequests: 0 } });
    } else if (hint === 'netlog') {
      parseNetlogInWorkerMock.mockResolvedValue({ events: [], result: { totalEvents: 0 } });
    } else {
      parseLogInWorkerMock.mockResolvedValue({ result: { stats: { total: 1 } } });
    }

    await parseUploadedInput({
      data,
      fileTypeHint: hint as 'har' | 'netlog' | 'log',
      useWorker: true,
    });

    expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalledTimes(1);
  });

  it('log 文本走 log 分支', async () => {
    const logResult = { stats: { total: 1 } };
    parseLogFileMock.mockReturnValue(logResult);

    const result = await parseUploadedInput({
      data: '[worker] Success GET:https://example.com +10ms',
      isTextLog: true,
      useWorker: false,
    });

    expect(result).toEqual({ kind: 'log', result: logResult });
    expect(parseLogFileMock).toHaveBeenCalled();
  });

  it('fileTypeHint=har 时走 HAR 分支并透传 repairInfo', async () => {
    const repairInfo = { repaired: true, recoveredEntries: 1, totalEntries: 1, droppedEntries: 0, recoveryRate: 1, reason: 'test', warnings: [] };
    const harResult = { totalRequests: 1 };
    parseHarMock.mockReturnValue(harResult);

    const result = await parseUploadedInput({
      data: JSON.stringify({ log: { entries: [] } }),
      fileTypeHint: 'har',
      repairInfo,
      useWorker: false,
    });

    expect(result).toEqual({
      kind: 'har',
      result: { totalRequests: 1, repairInfo },
      rawData: { log: { entries: [] } },
    });
    expect(parseHarMock).toHaveBeenCalledWith({ log: { entries: [] } });
  });

  it('绑定 HAR 后解析 HAR object', async () => {
    const harData = { log: { entries: [] } };
    const harResult = { totalRequests: 0 };
    parseHarMock.mockReturnValue(harResult);

    const result = await parseUploadedInput({
      data: harData,
      fileTypeHint: 'har',
      useWorker: false,
    });

    expect(result).toEqual({ kind: 'har', result: harResult, rawData: harData });
  });

  it('未绑定解析器时不再默认回退 NetLog', async () => {
    const netlogData = { events: [] };
    await expect(parseUploadedInput({
      data: JSON.stringify(netlogData),
      useWorker: false,
    })).rejects.toThrow('未绑定文件解析器');
    expect(parseLogMock).not.toHaveBeenCalled();
  });

  it('useWorker=true 时调用 NetLog worker 并返回 rawDataId', async () => {
    parseNetlogInWorkerMock.mockResolvedValue({
      events: [{ id: 1 }],
      result: { totalEvents: 1 },
      rawData: { events: [] },
      rawDataId: 'netlog-1',
      dataset: { status: 'unavailable' },
    });
    const onProgress = jest.fn();

    const result = await parseUploadedInput({
      data: { events: [] },
      fileTypeHint: 'netlog',
      useWorker: true,
      onProgress,
    });

    expect(result).toEqual({
      kind: 'netlog',
      events: [{ id: 1 }],
      result: { totalEvents: 1 },
      rawData: { events: [] },
      rawDataId: 'netlog-1',
      dataset: { status: 'unavailable' },
    });
    expect(parseNetlogInWorkerMock).toHaveBeenCalledWith({ events: [] }, {
      intakeTaskId: 'upload-task', onProgress, onStructuredProgress: undefined,
    });
  });

  it('useWorker=true 时调用 HAR worker 并返回 rawDataId', async () => {
    const repairInfo = { repaired: true, recoveredEntries: 1, totalEntries: 1, droppedEntries: 0, recoveryRate: 1, reason: 'test', warnings: [] };
    parseHarInWorkerMock.mockResolvedValue({
      result: { totalRequests: 1 },
      rawData: { log: { entries: [] } },
      rawDataId: 'har-1',
    });

    const result = await parseUploadedInput({
      data: { log: { entries: [] } },
      repairInfo,
      fileTypeHint: 'har',
      useWorker: true,
    });

    expect(result).toEqual({
      kind: 'har',
      result: { totalRequests: 1 },
      rawData: { log: { entries: [] } },
      rawDataId: 'har-1',
    });
    expect(parseHarInWorkerMock).toHaveBeenCalledWith({ log: { entries: [] } }, repairInfo, {
      intakeTaskId: 'upload-task', onProgress: undefined, onStructuredProgress: undefined,
    });
  });

  it('useWorker=true 时调用 Log worker', async () => {
    parseLogInWorkerMock.mockResolvedValue({ result: { stats: { total: 1 } } });

    const result = await parseUploadedInput({
      data: '[worker] Success GET:https://example.com +10ms',
      fileTypeHint: 'log',
      useWorker: true,
    });

    expect(result).toEqual({ kind: 'log', result: { stats: { total: 1 } } });
    expect(parseLogInWorkerMock).toHaveBeenCalled();
  });

  it('Trace File 通过动态 Worker 客户端返回有限上下文', async () => {
    const analysisResult: TraceAnalysisResult = {
      intake: {
        format: 'chromium-trace-object',
        encoding: 'plain-json',
        jsonBytes: 20,
        eventCount: 1,
        availableFamilies: ['main-thread'],
        warnings: [],
      },
      context: {
        processes: [],
        threads: [],
        frames: [],
        navigations: [],
        evidence: [],
        evidenceTotalCount: 0,
        evidenceReturnedCount: 0,
        quality: {
          level: 'insufficient',
          captureWindow: 'missing',
          navigationContext: 'missing',
          processThreadMetadata: 'missing',
          frameHierarchy: 'missing',
          rendererMainThread: 'missing',
          skippedEventCount: 0,
          warnings: [],
          disabledCapabilities: [],
        },
        warnings: [],
      },
      diagnosis: { diagnoses: [], evaluations: [] },
    };
    inspectTraceUploadInWorkerMock.mockReturnValue({
      promise: Promise.resolve({ kind: 'trace', result: analysisResult }),
      cancel: jest.fn(),
    });
    const file = new File(['{"traceEvents":[{}]}'], 'sample.trace');

    await expect(parseUploadedInput({
      data: file,
      fileTypeHint: 'trace',
      useWorker: true,
    })).resolves.toEqual({ kind: 'trace', result: analysisResult });
    expect(inspectTraceUploadInWorkerMock).toHaveBeenCalledWith(
      file,
      expect.objectContaining({ hint: 'trace' }),
    );
    expect(parseNetlogInWorkerMock).not.toHaveBeenCalled();
  });

  it('取消发生在 Trace 客户端加载前时，不再创建专用 Worker', async () => {
    await expect(parseUploadedInput({
      data: new File(['{"traceEvents":[]}'], 'cancelled.trace'),
      fileTypeHint: 'trace', useWorker: true,
      traceOwnerId: 'file-B', taskId: 'intake-B',
      isCancelled: () => true,
    })).rejects.toMatchObject({ detail: { code: 'TRACE_CANCELLED' } });
    expect(cancelActiveTraceWorkerTaskMock).not.toHaveBeenCalled();
    expect(inspectTraceUploadInWorkerMock).not.toHaveBeenCalled();
  });

  it('parser selected 后按五阶段单调投影 Trace Worker 子阶段', async () => {
    const onStructuredProgress = jest.fn();
    const analysisResult: TraceAnalysisResult = {
      intake: {
        format: 'chromium-trace-object',
        encoding: 'plain-json',
        jsonBytes: 1,
        eventCount: 0,
        availableFamilies: [],
        warnings: [],
      },
      context: {
        processes: [],
        threads: [],
        frames: [],
        navigations: [],
        evidence: [],
        evidenceTotalCount: 0,
        evidenceReturnedCount: 0,
        quality: {
          level: 'insufficient',
          captureWindow: 'missing',
          navigationContext: 'missing',
          processThreadMetadata: 'missing',
          frameHierarchy: 'missing',
          rendererMainThread: 'missing',
          skippedEventCount: 0,
          warnings: [],
          disabledCapabilities: [],
        },
        warnings: [],
      },
      diagnosis: { diagnoses: [], evaluations: [] },
    };
    inspectTraceUploadInWorkerMock.mockImplementation((_file, options) => {
      options.onProgress({
        phase: 'sniffing-source',
        processedBytes: 0,
        totalBytes: 100,
      });
      options.onProgress({ phase: 'reading-file', processedBytes: 100, totalBytes: 100 });
      options.onProgress({ phase: 'parsing-json' });
      options.onProgress({ phase: 'validating-trace' });
      options.onProgress({ phase: 'summarizing-intake' });
      options.onProgress({ phase: 'scan-events', processedEvents: 0, totalEvents: 100 });
      options.onProgress({ phase: 'scan-events', processedEvents: 100, totalEvents: 100 });
      options.onProgress({ phase: 'finalize-contexts' });
      options.onProgress({ phase: 'build-facts', processedEvents: 0, totalEvents: 2 });
      options.onProgress({ phase: 'build-facts', processedEvents: 2, totalEvents: 2 });
      return {
        promise: Promise.resolve({ kind: 'trace', result: analysisResult }),
        cancel: jest.fn(),
      };
    });

    await parseUploadedInput({
      data: new File(['{"traceEvents":[]}'], 'sample.trace'),
      fileTypeHint: 'trace',
      useWorker: true,
      taskId: 'task-1',
      onStructuredProgress,
    });

    expect(onStructuredProgress).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'task-1',
      phase: 'validating',
      phaseIndex: 1,
      label: '正在验证 Trace 结构',
    }));
    const projected = onStructuredProgress.mock.calls.map(
      ([progress]) => progress as AnalysisProgress,
    );
    const ratios = projected.map(progressRatio);
    expect(ratios.every((ratio, index) => index === 0 || ratio >= ratios[index - 1])).toBe(true);
    expect(projected.find(item => item.label === '正在汇总 Trace 接入信息')?.phase)
      .toBe('scanning-records');
    expect(projected.find(item => item.label === '正在整理 Trace 上下文')?.phase)
      .toBe('building-facts');
  });

  it('flag off 时仍识别 Trace，并返回固定 feature-disabled 错误', async () => {
    process.env.REACT_APP_ENABLE_TRACE_ANALYSIS = '0';
    inspectTraceUploadInWorkerMock.mockReturnValue({
      promise: Promise.resolve({
        kind: 'trace',
        result: {} as TraceAnalysisResult,
      }),
      cancel: jest.fn(),
    });

    const promise = parseUploadedInput({
      data: new File(['{"traceEvents":[]}'], 'sample.json'),
      fileTypeHint: 'trace',
      useWorker: true,
    });

    await expect(promise).rejects.toMatchObject({
      name: 'TraceWorkerError',
      detail: {
        code: 'TRACE_FEATURE_DISABLED',
        stage: 'validating-trace',
        recoverable: false,
      },
    });
    expect(parseNetlogInWorkerMock).not.toHaveBeenCalled();
  });

  it.each(['har', 'netlog'] as const)(
    '绑定 Trace 后若完整结构属于 %s，明确失败且不切换解析器',
    async source => {
    inspectTraceUploadInWorkerMock.mockReturnValue({
      promise: Promise.resolve({
        kind: 'detected-source',
        source,
        encoding: 'plain-json',
      }),
      cancel: jest.fn(),
    });
    const contents = source === 'har'
      ? '{"log":{"entries":[]}}'
      : '{"events":[]}';

    await expect(parseUploadedInput({
      data: new File([contents], 'sample.json'),
      fileTypeHint: 'trace',
      useWorker: true,
    })).rejects.toThrow(`文件结构属于 ${source}，与已绑定的 Trace 解析器不匹配`);

      expect(parseHarInWorkerMock).not.toHaveBeenCalled();
      expect(parseNetlogInWorkerMock).not.toHaveBeenCalled();
    },
  );

  it('在读取正文或启动 Worker 前拒绝 ZIP', async () => {
    const error = await parseUploadedInput({
      data: new File(['not inspected'], 'trace.zip'),
      fileTypeHint: 'trace',
      useWorker: true,
    }).catch(reason => reason);

    expect(error).toBeInstanceOf(TraceWorkerError);
    expect(error.detail).toMatchObject({
      code: 'TRACE_ZIP_UNSUPPORTED',
      stage: 'reading-file',
    });
    expect(inspectTraceUploadInWorkerMock).not.toHaveBeenCalled();
  });

  it('flag on 时 gzip Trace 继续进入 Trace 路径', async () => {
    inspectTraceUploadInWorkerMock.mockReturnValue({
      promise: Promise.resolve({
        kind: 'trace',
        result: {} as TraceAnalysisResult,
      }),
      cancel: jest.fn(),
    });
    const file = new File([new Uint8Array([0x1f, 0x8b])], 'sample.json.gz');

    await expect(parseUploadedInput({
      data: file,
      fileTypeHint: 'trace',
      useWorker: true,
    })).resolves.toEqual({ kind: 'trace', result: {} });
  });

  it('超过 100MB 的 NetLog 默认走 single scan Dataset worker 且不返回 rawDataId', async () => {
    const file = new File(['{}'], 'large-netlog.json', { type: 'application/json' });
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
    parseLargeNetlogFileInWorkerMock.mockResolvedValue({
      events: [{ id: 1 }],
      result: { totalEvents: 1, largeFileMode: { enabled: true } },
    });
    const onProgress = jest.fn();

    const result = await parseUploadedInput({
      data: file,
      fileTypeHint: 'netlog',
      useWorker: true,
      onProgress,
    });

    expect(result).toEqual({
      kind: 'netlog',
      events: [{ id: 1 }],
      result: { totalEvents: 1, largeFileMode: { enabled: true } },
      rawData: undefined,
      rawDataId: undefined,
      largeFileMode: true,
      dataset: {
        status: 'fallback',
        error: 'Dataset 模式尚未启用，当前使用大文件摘要 fallback。',
      },
    });
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenCalledWith(file, {
      intakeTaskId: 'upload-task', onProgress, onStructuredProgress: undefined, singleScanDataset: true,
    });
    expect(parseNetlogInWorkerMock).not.toHaveBeenCalled();
  });

  it('20–100MB NetLog 保留完整解析并复用预检流', async () => {
    const file = new File(['{}'], 'medium-netlog.json', { type: 'application/json' });
    Object.defineProperty(file, 'size', { value: 64 * 1024 * 1024 });
    const stream = new ReadableStream<Uint8Array>();
    const session = {
      kind: 'file-stream-session' as const,
      file,
      stream,
      container: 'plain' as const,
    };
    parseNetlogInWorkerMock.mockResolvedValue({
      events: [],
      result: { totalEvents: 0 },
    });

    await parseUploadedInput({
      data: session,
      fileTypeHint: 'netlog',
      useWorker: true,
    });

    expect(parseNetlogInWorkerMock).toHaveBeenCalledWith(
      session,
      expect.any(Object),
    );
    expect(parseLargeNetlogFileInWorkerMock).not.toHaveBeenCalled();
  });

  it('localStorage 显式关闭 single scan 时大 NetLog 回到摘要 fallback 路径', async () => {
    const file = new File(['{}'], 'large-netlog.json', { type: 'application/json' });
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
    window.localStorage.setItem('netlog_single_scan_dataset', '0');
    parseLargeNetlogFileInWorkerMock.mockResolvedValue({
      events: [{ id: 1 }],
      result: { totalEvents: 1, largeFileMode: { enabled: true } },
    });
    const onProgress = jest.fn();

    const result = await parseUploadedInput({
      data: file,
      fileTypeHint: 'netlog',
      useWorker: true,
      onProgress,
    });

    expect(result.kind).toBe('netlog');
    if (result.kind !== 'netlog') throw new Error('expected netlog result');
    expect(result.dataset).toEqual({
      status: 'fallback',
      error: 'Dataset 模式尚未启用，当前使用大文件摘要 fallback。',
    });
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenCalledWith(file, {
      intakeTaskId: 'upload-task', onProgress, onStructuredProgress: undefined, singleScanDataset: false,
    });
  });

  it('single scan flag 开启时大 NetLog 返回 ready Dataset 状态', async () => {
    const file = new File(['{}'], 'large-netlog.json', { type: 'application/json' });
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
    window.localStorage.setItem('netlog_single_scan_dataset', '1');
    parseLargeNetlogFileInWorkerMock.mockResolvedValue({
      events: [],
      result: { totalEvents: 1, largeFileMode: { enabled: true } },
      datasetMeta: {
        analysisId: 'netlog-dataset-1',
        fileName: 'large-netlog.json',
        fileSize: 101 * 1024 * 1024,
        fileType: 'application/json',
        importedAt: 1,
        status: 'ready',
        eventCount: 123,
      },
    });
    const onProgress = jest.fn();

    const result = await parseUploadedInput({
      data: file,
      fileTypeHint: 'netlog',
      useWorker: true,
      onProgress,
    });

    expect(result).toEqual({
      kind: 'netlog',
      events: [],
      result: { totalEvents: 1, largeFileMode: { enabled: true } },
      rawData: undefined,
      rawDataId: undefined,
      largeFileMode: true,
      dataset: {
        status: 'ready',
        analysisId: 'netlog-dataset-1',
        eventCount: 123,
        updatedAt: expect.any(Number),
      },
    });
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenCalledWith(file, {
      intakeTaskId: 'upload-task', onProgress, onStructuredProgress: undefined, singleScanDataset: true,
    });
    expect(parseNetlogInWorkerMock).not.toHaveBeenCalled();
  });

  it('single scan flag 开启但失败时回退到大文件摘要 fallback', async () => {
    const file = new File(['{}'], 'large-netlog.json', { type: 'application/json' });
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
    window.localStorage.setItem('netlog_single_scan_dataset', '1');
    parseLargeNetlogFileInWorkerMock
      .mockRejectedValueOnce(new Error('single scan failed'))
      .mockResolvedValueOnce({
        events: [{ id: 1 }],
        result: { totalEvents: 1, largeFileMode: { enabled: true } },
      });
    const onProgress = jest.fn();

    const result = await parseUploadedInput({
      data: file,
      fileTypeHint: 'netlog',
      useWorker: true,
      onProgress,
    });

    expect(result).toEqual({
      kind: 'netlog',
      events: [{ id: 1 }],
      result: { totalEvents: 1, largeFileMode: { enabled: true } },
      rawData: undefined,
      rawDataId: undefined,
      largeFileMode: true,
      dataset: {
        status: 'fallback',
        error: 'Dataset 模式尚未启用，当前使用大文件摘要 fallback。',
      },
    });
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenNthCalledWith(1, file, {
      intakeTaskId: 'upload-task', onProgress, onStructuredProgress: undefined, singleScanDataset: true,
    });
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenNthCalledWith(2, file, {
      intakeTaskId: 'upload-task', onProgress, onStructuredProgress: undefined, singleScanDataset: false,
    });
    expect(onProgress).toHaveBeenCalledWith('Single scan Dataset 构建失败，正在回退到大文件摘要解析...');
    expect(consoleWarnSpy).toHaveBeenCalledWith('[netlog-large]', expect.objectContaining({
      event: 'parseUploadedInput:single-scan-fallback',
      errorType: 'Error',
    }));
  });

  it('never retries a known file quality failure through the summary fallback', async () => {
    const file = new File(['{}'], 'large-netlog.json');
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
    window.localStorage.setItem('netlog_single_scan_dataset', '1');
    const error = fatalFileQuality('netlog', 'syntax');
    parseLargeNetlogFileInWorkerMock.mockRejectedValueOnce(error);
    await expect(parseUploadedInput({ data: file, fileTypeHint: 'netlog', useWorker: true })).rejects.toBe(error);
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenCalledTimes(1);
  });

  it.each(['WorkerCancellationError', 'WorkerTimeoutError', 'WorkerResourceStopError'])('does not restart cancelled/limited parsing through fallback: %s', async name => {
    const file = new File(['{}'], 'large-netlog.json');
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 });
    window.localStorage.setItem('netlog_single_scan_dataset', '1');
    const error = new Error('Cancellation not confirmed');
    error.name = name;
    parseLargeNetlogFileInWorkerMock.mockRejectedValueOnce(error);
    await expect(parseUploadedInput({ data: file, fileTypeHint: 'netlog', useWorker: true, taskId: 'B' })).rejects.toBe(error);
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenCalledTimes(1);
    expect(parseLargeNetlogFileInWorkerMock).toHaveBeenCalledWith(file, {
      intakeTaskId: 'B', onProgress: undefined, onStructuredProgress: undefined, singleScanDataset: true,
    });
  });
});
