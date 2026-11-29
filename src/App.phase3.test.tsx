import React from 'react';
import '@testing-library/jest-dom';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from './App';
import { parseUploadedInput } from './upload/parseUploadedInput';
import { importNetlogDatasetInWorker, isWorkerSupported, largeNetlogTimeout, releaseNetlogDatasetInWorker, releaseRawDataInWorker, releaseWorkerReportBudget } from './workers/workerClient';
import { exportReport } from './parsers/netlog/diagnosis';
import { message } from 'antd';
import { cancelActiveTraceWorkerTask } from './workers/traceWorkerRegistry';
import { downloadTextFile } from './utils/downloadTextFile';
import { buildAnalysisProgress } from './upload/analysisProgress';

let mockRealCompactUpload = false;
let mockRealIntake = false;
let mockSecondaryFileLoaded: React.ComponentProps<typeof import('./components/netlog/UploadZone').default>['onFileLoaded'];

jest.mock('./utils/downloadTextFile', () => ({ downloadTextFile: jest.fn() }));
// This suite owns legacy App intake/export contracts. WP09's actual relation
// controls and routing are covered with real AntD in App.sourceUpdate.
jest.mock('./components/shared/FileRelationshipsWorkbench', () => ({ __esModule: true, default: () => null }));

jest.mock('antd', () => {
  const Layout = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  Layout.Header = ({ children }: { children: React.ReactNode }) => <header>{children}</header>;
  Layout.Content = ({ children }: { children: React.ReactNode }) => <main>{children}</main>;
  return {
    Layout,
    Upload: jest.requireActual('antd/lib/upload').default,
    Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => <button onClick={onClick}>{children}</button>,
    Dropdown: ({ children, menu }: { children: React.ReactNode; menu?: { items?: Array<{ key: string; label: string; onClick?: () => void }> } }) => (
      <>
        {children}
        {menu?.items?.map(item => (
          <button key={item.key} onClick={item.onClick}>{item.label}</button>
        ))}
      </>
    ),
    FloatButton: () => null,
    Alert: () => null,
    Modal: ({ children, open, footer }: { children: React.ReactNode; open: boolean; footer: React.ReactNode }) =>
      open ? <div role="dialog">{children}{footer}</div> : null,
    Checkbox: ({ children, checked, onChange }: { children: React.ReactNode; checked: boolean; onChange: React.ChangeEventHandler<HTMLInputElement> }) =>
      <label><input type="checkbox" checked={checked} onChange={onChange} />{children}</label>,
    message: {
      success: jest.fn(),
      error: jest.fn(),
      warning: jest.fn(),
      info: jest.fn(),
    },
  };
});

jest.mock('@ant-design/icons', () => {
  const Icon = () => <span />;
  return new Proxy({}, { get: () => Icon });
});

jest.mock('./upload/parseUploadedInput', () => ({
  parseUploadedInput: jest.fn(),
}));

jest.mock('./upload/createFileFormatIntake', () => {
  const { FileFormatRegistry } = require('./upload/fileFormatRegistry');
  const parserIds = [
    'har@1',
    'chromium-netlog@1',
    'chromium-performance-trace@1',
    'go-service-log@1',
  ];
  return {
    createFileParseInput: async (file: File, taskId: string) => {
      const parserId = file.name.endsWith('.har')
        ? 'har@1'
        : file.name.endsWith('.log')
          ? 'go-service-log@1'
          : file.name.endsWith('.trace')
            ? 'chromium-performance-trace@1'
            : 'chromium-netlog@1';
      return {
        taskId,
        fileName: file.name,
        container: 'plain',
        value: { parserId },
        payload: file,
      };
    },
    createExecutableFileFormatRegistry: (options: { traceOwnerId?: string }) => new FileFormatRegistry(
      parserIds.map((parserId: string) => ({
        parserId,
        sourceKind: 'netlog',
        family: 'network',
        extensions: [],
        probe: async (input: { value: { parserId: string } }) => ({
          kind: input.value.parserId === parserId ? 'definite-match' : 'no-match',
          parserId,
          evidenceCodes: [],
        }),
        validate: async () => ({ ok: true, evidenceCodes: [] }),
        parse: async (input: { payload: unknown }, context: import('./upload/fileFormatTypes').ParseContext) => {
          const { parseUploadedInput } = require('./upload/parseUploadedInput');
          return parseUploadedInput({
            data: input.payload,
            fileTypeHint: parserId === 'har@1'
              ? 'har'
              : parserId === 'go-service-log@1'
                ? 'log'
                : parserId === 'chromium-performance-trace@1'
                  ? 'trace'
                  : 'netlog',
            ...(mockRealIntake ? {
              taskId: context.taskId,
              traceOwnerId: options.traceOwnerId,
              isCancelled: context.isCancelled,
              onStructuredProgress: context.onProgress,
            } : {}),
          });
        },
      })),
    ),
  };
});

jest.mock('./upload/useAnalysisIntake', () => {
  const useFakeIntake = (options: {
    onResult: (result: unknown, parserId: string) => Promise<void>;
  }) => {
    const { onResult } = options;
    const React = require('react');
    const [state, setState] = React.useState({ status: 'idle' });
    const taskRef = React.useRef(0);
    return {
      state,
      begin: () => setState({ status: 'probing' }),
      reportProgress: jest.fn(),
      prepare: async (input: {
        value: { parserId: string };
        payload: unknown;
      }) => {
        const task = ++taskRef.current;
        try {
          const { parseUploadedInput } = require('./upload/parseUploadedInput');
          const result = await parseUploadedInput({
            data: input.payload,
            fileTypeHint: input.value.parserId === 'har@1'
              ? 'har'
              : input.value.parserId === 'go-service-log@1'
                ? 'log'
                : input.value.parserId === 'chromium-performance-trace@1'
                  ? 'trace'
                  : 'netlog',
            onProgress: jest.fn(),
          });
          if (task !== taskRef.current) return;
          await onResult(result, input.value.parserId);
          if (task !== taskRef.current) return;
          setState({ status: 'completed' });
        } catch (error) {
          if (task !== taskRef.current) return;
          setState({
            status: 'failed',
            message: error instanceof Error
              ? error.message
              : error
                && typeof error === 'object'
                && 'message' in error
                ? String(error.message)
                : String(error),
          });
        }
      },
      confirm: jest.fn(),
      cancel: () => {
        taskRef.current += 1;
        setState({ status: 'idle' });
      },
      fail: (_taskId: string, message: string) => setState({
        status: 'failed',
        message,
      }),
    };
  };
  return {
    useAnalysisIntake(options: Parameters<typeof useFakeIntake>[0]) {
      // Tests select one hook implementation before mounting App.
      const useIntake = mockRealIntake
        ? jest.requireActual('./upload/useAnalysisIntake').useAnalysisIntake
        : useFakeIntake;
      return useIntake(options);
    },
  };
});

jest.mock('./parsers/netlog/diagnosis', () => ({
  exportReport: jest.fn(() => '# mock report'),
}));

jest.mock('./workers/workerClient', () => ({
  assertWorkerResultCurrent: jest.fn(),
  importNetlogDatasetInWorker: jest.fn(),
  isWorkerSupported: jest.fn(() => false),
  largeNetlogTimeout: jest.fn(() => 180_000),
  releaseNetlogDatasetInWorker: jest.fn(),
  releaseRawDataInWorker: jest.fn(),
  getWorkerReleaseAck: jest.fn(() => ({ status: 'released' })),
  releaseWorkerReportBudget: jest.fn<void, [object]>(),
}));

jest.mock('./workers/traceWorkerRegistry', () => ({
  cancelActiveTraceWorkerTask: jest.fn(),
  cancelTraceWorkerIntake: jest.fn(),
}));

jest.mock('./components/netlog/UploadZone', () => ({
  __esModule: true,
  default: (props: React.ComponentProps<typeof import('./components/netlog/UploadZone').default>) => {
    if (mockRealCompactUpload && props.compact) {
      mockSecondaryFileLoaded = props.onFileLoaded;
      const Upload = jest.requireActual('./components/netlog/UploadZone').default;
      return <Upload {...props} />;
    }
    const { onFileLoaded = () => undefined, compact } = props;
    return (
      <div>
        <button onClick={() => onFileLoaded({ events: [] }, false, undefined, 'netlog')}>{compact ? '追加 NetLog' : '上传 NetLog'}</button>
        <button onClick={() => onFileLoaded(new File(['{"events":[]}'], 'large-netlog.json', { type: 'application/json' }), false, undefined, 'netlog')}>上传大 NetLog 文件</button>
        <button onClick={() => onFileLoaded({ log: { entries: [] } }, false, undefined, 'har')}>{compact ? '追加 HAR' : '上传 HAR'}</button>
        <button onClick={() => onFileLoaded(new File(['{} '], 'replacement.har'), false, undefined, 'har')}>追加 HAR 文件</button>
        <button onClick={() => onFileLoaded('[worker] Success GET:https://example.com +10ms', true, undefined, 'log')}>上传 Log</button>
        <button onClick={() => onFileLoaded(new File(['{}'], 'sample.trace'), false, undefined, 'trace')}>{compact ? '追加 Trace' : '上传 Trace'}</button>
        {compact && <button onClick={() => onFileLoaded(new File(['{"events":[]}'], 'misleading.json'))}>追加未绑定 JSON</button>}
      </div>
    );
  },
}));

jest.mock('./components/upload/UploadEntry', () => ({
  __esModule: true,
  default: function MockUploadEntry({
    state,
    onFilesSelected,
    onConfirm,
    onReset,
    onCancel,
    onContinue,
    taskPanel,
  }: {
    state: {
      status: string;
      progress?: { label: string };
      resolution?: {
        kind: string;
        candidate?: { parserId: string };
        candidates?: Array<{ parserId: string }>;
      };
    };
    onFilesSelected: (files: File[]) => void;
    onConfirm: (parserId: string) => void;
    onReset: () => void;
    onCancel: () => void;
    onContinue: () => void;
    taskPanel?: React.ReactNode;
  }) {
    const React = require('react');
    const { useNavigation } = require('./contexts/NavigationContext');
    const { intent, navigateTo } = useNavigation();
    React.useEffect(() => {
      if (state.status !== 'awaiting-confirmation' || !state.resolution) return;
      const parserId = state.resolution.kind === 'recommended'
        ? state.resolution.candidate?.parserId
        : state.resolution.candidates?.[0]?.parserId;
      if (parserId) onConfirm(parserId);
    }, [state, onConfirm]);
    return (
      <section>
        <h1>导入诊断文件</h1>
        {taskPanel}
        {state.progress && <span>{state.progress.label}</span>}
        {state.status === 'ready' && <button onClick={onContinue}>立即查看结果</button>}
        {state.status === 'failed' ? (
          <div role="alert">{(state as { message?: string }).message}</div>
        ) : null}
        <button onClick={() => onFilesSelected([new File(['{}'], 'sample.json')])}>上传 NetLog</button>
        <button onClick={() => onFilesSelected([new File(['{}'], 'large-netlog.json')])}>上传大 NetLog 文件</button>
        <button onClick={() => onFilesSelected([new File(['{}'], 'sample.har')])}>上传 HAR</button>
        <button onClick={() => onFilesSelected([new File(['log'], 'sample.log')])}>上传 Log</button>
        <button onClick={() => onFilesSelected([new File(['{}'], 'sample.trace')])}>上传 Trace</button>
        <button onClick={() => navigateTo({ fileType: 'trace', tab: 'evidence' })}>设置旧 Trace intent</button>
        <button onClick={onReset}>重置选择</button>
        <button onClick={onCancel}>取消分析</button>
        <span>{intent ? '存在旧 intent' : '旧 intent 已清'}</span>
      </section>
    );
  },
}));

jest.mock('./components/netlog/SummaryCards', () => ({ __esModule: true, default: () => <div>SummaryCards</div> }));
jest.mock('./components/netlog/NetLogRequestList', () => ({ __esModule: true, default: () => <div>NetLogRequestList</div> }));
jest.mock('./components/netlog/ConclusionActionTab', () => ({
  __esModule: true,
  default: function MockConclusionActionTab({ onUploadMissingFile, onNavigate }: { onUploadMissingFile?: (data: unknown, isTextLog?: boolean, repairInfo?: unknown, fileTypeHint?: 'netlog' | 'har' | 'log') => void; onNavigate?: (tab: string, subTab?: string) => void }) {
    const { useNavigation } = require('./contexts/NavigationContext');
    const { navigateTo } = useNavigation();
    return (
      <div>
        <span>ConclusionActionTab</span>
        <button onClick={() => onUploadMissingFile?.({ log: { entries: [] } }, false, undefined, 'har')}>从结论追加 HAR</button>
        <button onClick={() => onUploadMissingFile?.({ events: [] }, false, undefined, 'netlog')}>从结论追加 NetLog</button>
        <button onClick={() => onNavigate?.('evidence')}>切到证据链</button>
        <button onClick={() => navigateTo({ fileType: 'trace', tab: 'conclusion' })}>设置追加旧 Trace intent</button>
      </div>
    );
  },
}));
jest.mock('./components/netlog/EvidenceChainTab', () => ({
  __esModule: true,
  default: function MockEvidenceChainTab({ onLookupConclusionsChange }: { onLookupConclusionsChange?: (conclusions: unknown[]) => void }) {
    const completeLookup = () => {
      onLookupConclusionsChange?.([
        {
          level: 'info',
          title: '客户端出口线索与服务端目标运营商不同',
          detail: 'CIP 侧运营商为中国移动，SIP 侧运营商为中国电信。',
          evidence: ['CIP：中国移动：183.205.137.81', 'SIP：中国电信：171.8.194.33'],
          nextAction: '结合同运营商线路验证。',
        },
      ]);
    };
    return <div>EvidenceChainTab<button onClick={completeLookup}>完成 IP 查询</button></div>;
  },
}));
jest.mock('./components/netlog/ExpertAnalysisTab', () => ({ __esModule: true, default: () => <div>ExpertAnalysisTab</div> }));
jest.mock('./components/shared/ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
jest.mock('./components/shared/AnalysisDisclaimer', () => ({ AnalysisDisclaimer: () => <div>AnalysisDisclaimer</div> }));
jest.mock('./components/shared/LoadingOverlay', () => ({ LoadingOverlay: () => null }));
jest.mock('./components/har/HarResultPage', () => ({
  __esModule: true,
  default: ({ fileSize, appendContent }: { fileSize?: number; appendContent?: React.ReactNode }) => <div>HarResultPage<span data-testid="har-file-size">{fileSize ?? 'unknown'}</span>{appendContent}</div>,
}));
jest.mock('./components/log/LogResultPage', () => ({ __esModule: true, default: () => <div>LogResultPage</div> }));
jest.mock('./components/trace/TraceResultPage', () => ({ __esModule: true, default: () => <div>TraceResultPage</div> }));
jest.mock('./components/raw/RawEvidenceExplorer', () => ({ __esModule: true, default: () => <div>RawEvidenceExplorer</div> }));

const parseUploadedInputMock = parseUploadedInput as jest.Mock;
const isWorkerSupportedMock = isWorkerSupported as jest.Mock;
const largeNetlogTimeoutMock = largeNetlogTimeout as jest.Mock;
const importNetlogDatasetInWorkerMock = importNetlogDatasetInWorker as jest.Mock;
const releaseNetlogDatasetInWorkerMock = releaseNetlogDatasetInWorker as jest.Mock;
const releaseRawDataInWorkerMock = releaseRawDataInWorker as jest.Mock;
const exportReportMock = exportReport as jest.Mock;
const cancelActiveTraceWorkerTaskMock = cancelActiveTraceWorkerTask as jest.Mock;

async function uploadShortcut(file: File) {
  // The native file picker is hidden behind the shortcut’s upload control.
  // eslint-disable-next-line testing-library/no-node-access
  const input = document.querySelector<HTMLInputElement>('.har-append-panel input[type=file]');
  if (!input) throw new Error('Real HAR shortcut file input missing');
  await waitFor(() => expect(input).toBeEnabled());
  await userEvent.upload(input, file);
}

describe('App Phase 3 upload behavior', () => {
  let consoleInfoSpy: jest.SpyInstance;

  beforeEach(() => {
    mockRealCompactUpload = false;
    mockRealIntake = false;
    mockSecondaryFileLoaded = undefined;
    consoleInfoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    window.location.hash = '';
    parseUploadedInputMock.mockReset();
    isWorkerSupportedMock.mockReturnValue(false);
    largeNetlogTimeoutMock.mockClear();
    largeNetlogTimeoutMock.mockReturnValue(180_000);
    releaseRawDataInWorkerMock.mockClear();
    releaseRawDataInWorkerMock.mockResolvedValue({ released: true });
    (releaseWorkerReportBudget as jest.MockedFunction<typeof releaseWorkerReportBudget>).mockClear();
    importNetlogDatasetInWorkerMock.mockClear();
    importNetlogDatasetInWorkerMock.mockResolvedValue({ analysisId: 'dataset-1', eventCount: 1 });
    releaseNetlogDatasetInWorkerMock.mockClear();
    releaseNetlogDatasetInWorkerMock.mockResolvedValue({ released: true });
    exportReportMock.mockClear();
    exportReportMock.mockReturnValue('# mock report');
    cancelActiveTraceWorkerTaskMock.mockClear();
    (downloadTextFile as jest.Mock).mockClear();
    URL.createObjectURL = jest.fn(() => 'blob:mock');
    URL.revokeObjectURL = jest.fn();
  });

  afterEach(() => {
    consoleInfoSpy.mockRestore();
  });

  it('NetLog 首次上传后进入结论入口', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'netlog',
      events: [{ id: 1 }],
      result: {
        totalEvents: 1,
        uniqueSources: 1,
        peakConcurrency: 1,
        urlRequests: [],
        errors: [],
        warnings: [],
        info: [],
        slowRequests: [],
      },
      rawData: { events: [] },
      rawDataId: 'netlog-1',
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 NetLog'));

    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
    const conclusion = await screen.findByText('ConclusionActionTab');
    const disclaimer = screen.getByText('AnalysisDisclaimer');
    expect(disclaimer.compareDocumentPosition(conclusion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(screen.getByText('切到证据链'));
    expect(screen.queryByText('AnalysisDisclaimer')).toBeNull();
  });

  it('首页展示本地诊断控制台与唯一共享上传入口', () => {
    process.env.REACT_APP_ENABLE_TRACE_ANALYSIS = '1';
    render(<App />);

    expect(screen.getByText('导入诊断文件')).not.toBeNull();
    expect(screen.getByText('仅在本机处理')).not.toBeNull();
    expect(screen.getByText('文件不会上传服务器')).not.toBeNull();
    expect(screen.getByText('2 个原始证据名额')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '采集指南' })).toBeNull();
    expect(screen.getByRole('heading', { name: '如何采集诊断文件？' })).not.toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getAllByText('上传 NetLog')).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'IP 归属查询' })).not.toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(5);
    expect(screen.getByText('仅采集参考 · 当前不支持导入')).not.toBeNull();
    expect(screen.getByRole('textbox', { name: '待查询的 IP 地址' }).getAttribute('value')).toBe('');
    delete process.env.REACT_APP_ENABLE_TRACE_ANALYSIS;
  });

  it('HAR 首次上传后进入请求入口', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'har',
      result: { totalRequests: 1, entries: [] },
      rawData: { log: { entries: [] } },
      rawDataId: 'har-1',
    });

    render(<App />);
    await userEvent.click(await screen.findByText('上传 HAR'));

    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    expect((await screen.findByTestId('har-file-size')).textContent).toBe('2');
  });

  it('replaces HAR file metadata on append and clears it when no source file is supplied', async () => {
    mockRealCompactUpload = true;
    parseUploadedInputMock.mockResolvedValue({
      kind: 'har', result: { totalRequests: 1, entries: [] },
    });
    render(<App />);
    await userEvent.click(screen.getByText('上传 HAR'));
    expect((await screen.findByTestId('har-file-size')).textContent).toBe('2');
    await uploadShortcut(new File(['{} '], 'replacement.har'));
    await waitFor(() => expect(screen.getByTestId('har-file-size').textContent).toBe('3'));
    // File selection always supplies a File. Keep the separate fileless
    // callback contract assertion without inventing a user-facing button.
    expect(mockSecondaryFileLoaded).toBeDefined();
    await act(async () => mockSecondaryFileLoaded?.({ log: { entries: [] } }, false, undefined, 'har'));
    await waitFor(() => expect(screen.getByTestId('har-file-size').textContent).toBe('unknown'));
    await userEvent.click(screen.getByText('重新上传'));
    expect(screen.queryByTestId('har-file-size')).toBeNull();
    await userEvent.click(await screen.findByText('上传 HAR'));
    expect((await screen.findByTestId('har-file-size')).textContent).toBe('2');
  });

  it('Log 首次上传后进入概览入口', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'log',
      result: { stats: { total: 1 }, entries: [], groups: [], insight: {} },
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 Log'));

    await waitFor(() => expect(window.location.hash).toBe('#log/overview'));
  });

  it('Trace 首次上传进入独立 Trace 结果页', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'trace',
      result: {
        format: 'chromium-trace-object',
        encoding: 'plain-json',
        jsonBytes: 20,
        eventCount: 1,
        availableFamilies: [],
        warnings: [],
      },
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 Trace'));

    await waitFor(() => expect(window.location.hash).toBe('#trace/conclusion'));
    expect(await screen.findByText('TraceResultPage')).not.toBeNull();
    expect(screen.queryByText('ConclusionActionTab')).toBeNull();
  });

  it('不再展示会自动切换数据源的问题场景', () => {
    process.env.REACT_APP_ENABLE_TRACE_ANALYSIS = '1';
    render(<App />);

    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/已切换到页面性能分析/)).toBeNull();
    delete process.env.REACT_APP_ENABLE_TRACE_ANALYSIS;
  });

  it('Trace 功能关闭时留在上传页并显示能力未开放提示', async () => {
    parseUploadedInputMock.mockRejectedValue({
      name: 'TraceWorkerError',
      message: '检测到 Chromium Performance Trace，当前版本尚未开放性能分析。',
      detail: { code: 'TRACE_FEATURE_DISABLED' },
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 Trace'));

    await waitFor(() => expect(
      screen.getByRole('alert').textContent,
    ).toContain('检测到 Chromium Performance Trace，当前版本尚未开放性能分析。'));
    expect(window.location.hash).toBe('');
    expect(screen.queryByText('ConclusionActionTab')).toBeNull();
  });

  it('StrictMode effect 预清理后 Trace 结果仍能正常 settle', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'trace',
      result: {
        format: 'chromium-trace-object',
        encoding: 'plain-json',
        jsonBytes: 20,
        eventCount: 1,
        availableFamilies: [],
        warnings: [],
      },
    });

    render(<React.StrictMode><App /></React.StrictMode>);
    await userEvent.click(screen.getByText('上传 Trace'));

    await waitFor(() => expect(window.location.hash).toBe('#trace/conclusion'));
  });

  it('追加 Trace 明确提示不参与 HAR/NetLog 联合诊断', async () => {
    mockRealCompactUpload = true;
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
      })
      .mockResolvedValueOnce({
        kind: 'trace',
        result: {
          format: 'chromium-trace-object',
          encoding: 'plain-json',
          jsonBytes: 20,
          eventCount: 1,
          availableFamilies: [],
          warnings: [],
        },
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 HAR'));
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    await uploadShortcut(new File(['{}'], 'sample.trace'));

    await waitFor(() => expect(message.warning).toHaveBeenCalledWith(
      'Trace 当前不参与 HAR/NetLog 联合诊断',
    ));
    expect(window.location.hash).toBe('#har/summary');
  });

  it('Trace 取消是正常控制流且不显示解析失败', async () => {
    parseUploadedInputMock.mockRejectedValue({
      detail: { code: 'TRACE_CANCELLED' },
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 Trace'));

    await waitFor(() => expect(parseUploadedInputMock).toHaveBeenCalled());
    expect(message.error).not.toHaveBeenCalled();
  });

  it('独立追加 HAR 保留旧 Trace progress 和 success，仅在新文件查看其结果', async () => {
    mockRealIntake = true;
    let resolveTrace!: (value: unknown) => void;
    let traceOptions!: Parameters<typeof parseUploadedInput>[0];
    parseUploadedInputMock
      .mockImplementationOnce((options: Parameters<typeof parseUploadedInput>[0]) => {
        traceOptions = options;
        return new Promise(resolve => {
          resolveTrace = resolve;
        });
      })
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 Trace'));
    await waitFor(() => expect(parseUploadedInputMock).toHaveBeenCalledTimes(1));
    cancelActiveTraceWorkerTaskMock.mockClear();
    await userEvent.click(screen.getByText('上传 HAR'));
    expect(cancelActiveTraceWorkerTaskMock).not.toHaveBeenCalled();
    expect(parseUploadedInputMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('排队中')).toBeInTheDocument();
    if (!traceOptions.taskId || !traceOptions.onStructuredProgress) throw new Error('Real intake progress contract missing');
    const taskId = traceOptions.taskId;
    act(() => traceOptions.onStructuredProgress?.(buildAnalysisProgress({
      taskId, parserId: 'chromium-performance-trace@1',
      phase: 'scanning-records', label: '旧 Trace 进度', mode: 'indeterminate',
      phaseIndex: 2, phaseCount: 5, startedAt: Date.now(), updatedAt: Date.now(),
    })));
    expect(screen.getByText('旧 Trace 进度')).toBeInTheDocument();

    await act(async () => resolveTrace({
      kind: 'trace',
      result: {
        format: 'chromium-trace-object',
        encoding: 'plain-json',
        jsonBytes: 20,
        eventCount: 1,
        availableFamilies: [],
        warnings: [],
      },
    }));
    // The session owner is a DOM identity contract, including when its contents are hidden.
    // eslint-disable-next-line testing-library/no-node-access
    const original = document.querySelector<HTMLElement>('[data-local-session="current"]');
    if (!original) throw new Error('Original Trace owner missing');
    await userEvent.click(await within(original).findByRole('button', { name: '立即查看结果' }));
    expect(await screen.findByText('TraceResultPage')).toBeInTheDocument();
    expect(within(original).queryByText('已导入文件与任务')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '首页与文件任务' }));
    // eslint-disable-next-line testing-library/no-node-access -- Scope the restored task panel to the original owner.
    const currentTasks = original.querySelector<HTMLElement>('.local-file-tasks');
    if (!currentTasks) throw new Error('Restored file task panel missing');
    const harTask = within(currentTasks).getAllByRole('listitem').find(item => within(item).queryByText('sample.har'));
    if (!harTask) throw new Error('Independent HAR task missing');
    await waitFor(() => expect(within(harTask).getByRole('button', { name: '查看任务' })).toBeEnabled());
    await userEvent.click(within(harTask).getByRole('button', { name: '查看任务' }));
    // eslint-disable-next-line testing-library/no-node-access -- Verify a different owner receives the appended file.
    const appended = document.querySelector<HTMLElement>('[data-local-session="file-session-1"]');
    if (!appended) throw new Error('Independent HAR owner missing');
    await userEvent.click(await within(appended).findByRole('button', { name: '立即查看结果' }));

    expect(window.location.hash).toBe('#har/summary');
    expect(within(appended).queryByText('TraceResultPage')).toBeNull();
    expect(within(original).getByText('TraceResultPage')).toBeInTheDocument();
    expect(traceOptions.isCancelled?.()).toBe(false);
    expect(cancelActiveTraceWorkerTaskMock.mock.calls.some(([owner]) => owner === 'current')).toBe(false);
  });

  it.each(['reset', 'unmount'] as const)('%s rejects old Trace progress, success and error for its own lifetime', async action => {
    mockRealIntake = true;
    // Exercise both terminal responses with a fresh owner, not an impossible
    // promise that succeeds and then rejects.
    for (const terminal of ['success', 'error'] as const) {
      let resolveTrace!: (value: unknown) => void;
      let rejectTrace!: (error: Error) => void;
      let traceOptions!: Parameters<typeof parseUploadedInput>[0];
      parseUploadedInputMock.mockImplementationOnce((options: Parameters<typeof parseUploadedInput>[0]) => {
        traceOptions = options;
        return new Promise((resolve, reject) => { resolveTrace = resolve; rejectTrace = reject; });
      });
      const view = render(<App />);
      await userEvent.click(screen.getByText('上传 Trace'));
      await waitFor(() => expect(traceOptions.onStructuredProgress).toBeDefined());
      cancelActiveTraceWorkerTaskMock.mockClear();
      const hashBeforeUnmount = window.location.hash;
      if (action === 'reset') await userEvent.click(screen.getByText('重置选择'));
      else view.unmount();
      expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalledTimes(1);
      expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalledWith('current');
      expect(traceOptions.isCancelled?.()).toBe(true);
      if (!traceOptions.taskId) throw new Error('Real intake task ID missing');
      const taskId = traceOptions.taskId;
      await act(async () => {
        traceOptions.onStructuredProgress?.(buildAnalysisProgress({
          taskId, parserId: 'chromium-performance-trace@1', phase: 'scanning-records',
          label: '旧 Trace 进度', mode: 'indeterminate', phaseIndex: 2, phaseCount: 5,
          startedAt: Date.now(), updatedAt: Date.now(),
        }));
        if (terminal === 'success') resolveTrace({
          kind: 'trace', result: {
            format: 'chromium-trace-object', encoding: 'plain-json', jsonBytes: 20,
            eventCount: 1, availableFamilies: [], warnings: [],
          },
        });
        else rejectTrace(new Error('旧 Trace error'));
      });
      expect(screen.queryByText('旧 Trace 进度')).toBeNull();
      expect(screen.queryByText('TraceResultPage')).toBeNull();
      expect(screen.queryByText('旧 Trace error')).toBeNull();
      expect(message.error).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(action === 'reset' ? '' : hashBeforeUnmount);
      view.unmount();
    }
  });

  it('新文件选择清除旧 Trace intent，旧导航不覆盖新结果', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'har',
      result: { totalRequests: 1, entries: [] },
    });

    render(<App />);
    await userEvent.click(screen.getByText('设置旧 Trace intent'));
    await waitFor(() => expect(window.location.hash).toBe('#trace/evidence'));
    cancelActiveTraceWorkerTaskMock.mockClear();
    await userEvent.click(screen.getByText('上传 HAR'));

    expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
  });

  it('追加选择立即取消旧 Trace 并清除旧 intent', async () => {
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'netlog',
        events: [{ id: 1 }],
        result: {
          totalEvents: 1,
          uniqueSources: 1,
          peakConcurrency: 1,
          urlRequests: [],
          errors: [],
          warnings: [],
          info: [],
          slowRequests: [],
        },
      })
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 NetLog'));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
    await userEvent.click(screen.getByText('设置追加旧 Trace intent'));
    await waitFor(() => expect(window.location.hash).toBe('#trace/conclusion'));
    cancelActiveTraceWorkerTaskMock.mockClear();
    await userEvent.click(screen.getByText('从结论追加 HAR'));

    expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
  });

  it.each([
    ['重置选择'],
    ['取消分析'],
  ])('%s 清除旧 Trace intent', async (actionLabel) => {
    render(<App />);
    await userEvent.click(screen.getByText('设置旧 Trace intent'));
    await waitFor(() => expect(window.location.hash).toBe('#trace/evidence'));
    await userEvent.click(screen.getByText(actionLabel));

    expect(await screen.findByText('旧 intent 已清')).not.toBeNull();
  });

  it('reset 和 unmount 都取消活动 Trace Worker', async () => {
    mockRealCompactUpload = true;
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
      })
      .mockImplementationOnce(() => new Promise(() => undefined));

    const view = render(<App />);
    await userEvent.click(screen.getByText('上传 HAR'));
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    await uploadShortcut(new File(['{}'], 'sample.trace'));
    await waitFor(() => expect(parseUploadedInputMock).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByText('重新上传'));
    expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalled();

    cancelActiveTraceWorkerTaskMock.mockClear();
    view.unmount();
    expect(cancelActiveTraceWorkerTaskMock).toHaveBeenCalledTimes(1);
  });

  it('先 NetLog 后追加 HAR，仍停留 NetLog 结论入口', async () => {
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'netlog',
        events: [{ id: 1 }],
        result: {
          totalEvents: 1,
          uniqueSources: 1,
          peakConcurrency: 1,
          urlRequests: [],
          errors: [],
          warnings: [],
          info: [],
          slowRequests: [],
        },
        rawData: { events: [] },
        rawDataId: 'netlog-1',
      })
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
        rawData: { log: { entries: [] } },
        rawDataId: 'har-1',
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 NetLog'));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
    await userEvent.click(screen.getByText('从结论追加 HAR'));

    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
  });

  it('先 HAR 后追加 NetLog，切到 NetLog 结论入口', async () => {
    mockRealCompactUpload = true;
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
        rawData: { log: { entries: [] } },
        rawDataId: 'har-1',
      })
      .mockResolvedValueOnce({
        kind: 'netlog',
        events: [{ id: 1 }],
        result: {
          totalEvents: 1,
          uniqueSources: 1,
          peakConcurrency: 1,
          urlRequests: [],
          errors: [],
          warnings: [],
          info: [],
          slowRequests: [],
        },
        rawData: { events: [] },
        rawDataId: 'netlog-1',
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 HAR'));
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    await uploadShortcut(new File(['{"events":[]}'], 'sample.json'));

    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
  });

  it('追加 JSON 先经过格式 gateway 绑定解析器', async () => {
    mockRealCompactUpload = true;
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'har',
        result: { totalRequests: 1, entries: [] },
      })
      .mockResolvedValueOnce({
        kind: 'netlog',
        events: [],
        result: {
          totalEvents: 0,
          uniqueSources: 0,
          peakConcurrency: 0,
          urlRequests: [],
          errors: [],
          warnings: [],
          info: [],
          slowRequests: [],
        },
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 HAR'));
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    await uploadShortcut(new File(['{"events":[]}'], 'misleading.json'));

    await waitFor(() => expect(parseUploadedInputMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileTypeHint: 'netlog' }),
    ));
    expect(window.location.hash).toBe('#netlog/conclusion');
  });

  it('worker supported 时替换同类型 NetLog 会释放旧 rawDataId', async () => {
    isWorkerSupportedMock.mockReturnValue(true);
    parseUploadedInputMock
      .mockResolvedValueOnce({
        kind: 'netlog',
        events: [{ id: 1 }],
        result: {
          totalEvents: 1,
          uniqueSources: 1,
          peakConcurrency: 1,
          urlRequests: [],
          errors: [],
          warnings: [],
          info: [],
          slowRequests: [],
        },
        rawData: { events: [] },
        rawDataId: 'netlog-old',
      })
      .mockResolvedValueOnce({
        kind: 'netlog',
        events: [{ id: 2 }],
        result: {
          totalEvents: 1,
          uniqueSources: 1,
          peakConcurrency: 1,
          urlRequests: [],
          errors: [],
          warnings: [],
          info: [],
          slowRequests: [],
        },
        rawData: { events: [] },
        rawDataId: 'netlog-new',
      });

    render(<App />);
    await userEvent.click(screen.getByText('上传 NetLog'));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
    await userEvent.click(screen.getByText('从结论追加 NetLog'));

    await waitFor(() => expect(releaseRawDataInWorkerMock).toHaveBeenCalledWith({ rawDataId: 'netlog-old' }));
  });

  it('worker supported 且大文件 fallback 时会后台启动 Dataset 索引', async () => {
    isWorkerSupportedMock.mockReturnValue(true);
    parseUploadedInputMock.mockResolvedValue({
      kind: 'netlog',
      events: [],
      result: {
        totalEvents: 100000,
        uniqueSources: 1,
        peakConcurrency: 1,
        largeFileMode: {
          enabled: true,
          fileSize: 326_930_225,
          bytesRead: 326_930_225,
          parsedEvents: 123,
          skippedEvents: 0,
          truncatedEventsPreview: true,
          reachedEventsEnd: true,
        },
        urlRequests: [],
        errors: [],
        warnings: [],
        info: [],
        slowRequests: [],
      },
      rawData: undefined,
      rawDataId: undefined,
      dataset: {
        status: 'fallback',
        error: 'Dataset 模式尚未启用，当前使用大文件摘要 fallback。',
      },
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传大 NetLog 文件'));

    await waitFor(() => expect(importNetlogDatasetInWorkerMock).toHaveBeenCalledWith(
      expect.any(File),
      expect.objectContaining({ onProgress: expect.any(Function), timeout: 180_000 })
    ));
    await waitFor(() => expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({ event: 'upload-flow:dataset-ready', datasetEventCount: 1 })
    ));
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({ event: 'upload-flow:upload-start' })
    );
    expect(consoleInfoSpy.mock.calls.flat().join(' ')).not.toContain('large-netlog.json');
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({ event: 'upload-flow:summary-ready', eventsPreview: 0 })
    );
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({ event: 'upload-flow:dataset-auto-start', datasetStatus: 'importing' })
    );
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({ event: 'upload-flow:dataset-takeover', activeExpertViews: expect.arrayContaining(['events', 'data-loaded', 'dns', 'proxy', 'quic', 'http2', 'sockets', 'endpoint-evidence']) })
    );
    expect(largeNetlogTimeoutMock).toHaveBeenCalledWith(expect.any(Number));
  });

  it('大文件 single scan 已返回 ready Dataset 时不再后台二次索引', async () => {
    isWorkerSupportedMock.mockReturnValue(true);
    parseUploadedInputMock.mockResolvedValue({
      kind: 'netlog',
      events: [],
      result: {
        totalEvents: 123,
        uniqueSources: 1,
        peakConcurrency: 1,
        largeFileMode: {
          enabled: true,
          fileSize: 326_930_225,
          bytesRead: 326_930_225,
          parsedEvents: 123,
          skippedEvents: 0,
          truncatedEventsPreview: true,
          reachedEventsEnd: true,
        },
        urlRequests: [],
        errors: [],
        warnings: [],
        info: [],
        slowRequests: [],
      },
      rawData: undefined,
      rawDataId: undefined,
      dataset: {
        status: 'ready',
        analysisId: 'netlog-dataset-single-scan',
        eventCount: 123,
        updatedAt: Date.now(),
      },
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传大 NetLog 文件'));

    await waitFor(() => expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({
        event: 'upload-flow:dataset-ready',
        analysisId: 'netlog-dataset-single-scan',
        datasetEventCount: 123,
        singleScanDataset: true,
      })
    ));
    expect(importNetlogDatasetInWorkerMock).not.toHaveBeenCalled();
    expect(consoleInfoSpy).not.toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({ event: 'upload-flow:dataset-auto-start' })
    );
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      '[netlog-upload-flow]',
      expect.objectContaining({
        event: 'upload-flow:dataset-takeover',
        analysisId: 'netlog-dataset-single-scan',
        singleScanDataset: true,
      })
    );
  });

  it('worker supported 时重置只释放当前页持有的 rawData，不发送共享全局释放', async () => {
    isWorkerSupportedMock.mockReturnValue(true);
    parseUploadedInputMock.mockResolvedValue({
      kind: 'har',
      result: { totalRequests: 1, entries: [] },
      rawData: { log: { entries: [] } },
      rawDataId: 'har-1',
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 HAR'));
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    releaseRawDataInWorkerMock.mockClear();
    releaseRawDataInWorkerMock.mockResolvedValue({ released: true });
    await userEvent.click(screen.getByText('重新上传'));

    await waitFor(() => expect(releaseRawDataInWorkerMock).toHaveBeenCalledWith({ rawDataId: 'har-1' }, expect.objectContaining({ releaseId: expect.any(String) })));
    expect(releaseRawDataInWorkerMock).not.toHaveBeenCalledWith({ all: true });
    expect(releaseNetlogDatasetInWorkerMock).not.toHaveBeenCalledWith({ all: true });
  });

  it('导出 Markdown 时会传入当前 IP 查询结论', async () => {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'netlog',
      events: [{ id: 1 }],
      result: {
        totalEvents: 1,
        uniqueSources: 1,
        peakConcurrency: 1,
        urlRequests: [],
        errors: [],
        warnings: [],
        info: [],
        slowRequests: [],
      },
      rawData: { events: [] },
      rawDataId: 'netlog-1',
    });

    render(<App />);
    await userEvent.click(screen.getByText('上传 NetLog'));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
    await userEvent.click(screen.getByText('切到证据链'));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/evidence'));
    await userEvent.click(await screen.findByText('完成 IP 查询'));
    await userEvent.click(screen.getByText('Markdown 报告'));

    await waitFor(() => expect(exportReportMock).toHaveBeenCalledWith(expect.any(Object), {
      ipRoutingConclusions: [
        expect.objectContaining({
          title: '客户端出口线索与服务端目标运营商不同',
        }),
      ],
    }));
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByText('完成 IP 查询'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  async function loadExportFixture() {
    parseUploadedInputMock.mockResolvedValue({
      kind: 'netlog',
      events: [],
      result: {
        totalEvents: 0, uniqueSources: 1, peakConcurrency: 1,
        urlRequests: [{
          id: 7, url: 'https://private.example.test/account?token=FAKE_EXPORT_VALUE',
          method: 'GET', status: 'line,"quoted"\nnext', statusCode: 0,
          duration: 0, error: -101, timeline: { dns: { start: 0, end: 0, duration: 0 } },
        }],
        proxyInfo: { proxySettings: { password: 'FAKE_PROXY_VALUE' } },
        errors: [{ severity: 'error', category: 'network', message: 'Failure',
          detail: '/Users/synthetic-user/private.txt', time: 0 }],
        warnings: [], info: [], slowRequests: [],
      },
    });
    render(<App />);
    await userEvent.click(screen.getByText('上传 NetLog'));
    await screen.findByText('ConclusionActionTab');
  }

  it('默认 JSON 导出保留原地址、代理和错误详情及旧结构', async () => {
    await loadExportFixture();
    await userEvent.click(screen.getByText('JSON 数据'));
    expect(downloadTextFile).not.toHaveBeenCalled();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText('JSON')).toBeInTheDocument();
    expect(screen.getByText('当前 NetLog 分析结果：结构化分析数据')).toBeInTheDocument();
    expect(screen.queryByText(/当前 Trace 分析结果/)).not.toBeInTheDocument();
    const preview = screen.getByRole('textbox', { name: '导出内容' });
    await userEvent.click(screen.getByRole('button', { name: '下载文件' }));
    const text = (downloadTextFile as jest.Mock).mock.calls[0][1];
    expect(text).toBe(preview.getAttribute('value') ?? (preview as HTMLTextAreaElement).value);
    expect(text.includes('FAKE_EXPORT_VALUE')).toBe(true);
    expect(text.includes('FAKE_PROXY_VALUE')).toBe(true);
    expect(text.includes('private.example.test')).toBe(true);
    expect(text.includes('/Users/')).toBe(true);
    expect(Object.keys(JSON.parse(text))).toEqual(['exportTime', 'overview', 'proxyInfo', 'requests', 'errors']);
  });

  it('CSV 保留零和负错误码，并转义引号和换行', async () => {
    await loadExportFixture();
    await userEvent.click(screen.getByText('CSV 请求列表'));
    await userEvent.click(screen.getByRole('button', { name: '下载文件' }));
    const text = (downloadTextFile as jest.Mock).mock.calls[0][1];
    expect(text.includes('"line,""quoted""\nnext"')).toBe(true);
    expect(text.includes('"0","0","-101","0"')).toBe(true);
  });

  it('JSON 原字段默认可见；取消不下载且重置清除预览', async () => {
    await loadExportFixture();
    await userEvent.click(screen.getByText('JSON 数据'));
    expect(screen.queryByRole('checkbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '下载文件' }));
    const text = (downloadTextFile as jest.Mock).mock.calls[0][1];
    expect(text.includes('FAKE_EXPORT_VALUE')).toBe(true);
    expect(text.includes('FAKE_PROXY_VALUE')).toBe(true);
    expect(text.includes('/Users/synthetic-user/private.txt')).toBe(true);
    expect(JSON.parse(text)).not.toHaveProperty('schema');
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(downloadTextFile).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByText('JSON 数据'));
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('textbox', { name: '导出内容' })).toBeInTheDocument();
    await userEvent.click(screen.getByText('重新上传'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
