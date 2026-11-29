import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DatasetRawEvidenceExplorer from './DatasetRawEvidenceExplorer';
import {
  getNetlogEventDetailInWorker,
  getNetlogRawEvidenceMetadataInWorker,
  getNetlogRawEvidenceStructureInWorker,
  queryNetlogRawEvidenceEventsInWorker,
} from '../../workers/workerClient';
import type { NetlogRawEvidenceMetadataValueView } from '../../workers/netlogDatasetViews';
import type { NetlogEventRow } from '../../workers/netlogDatasetQuery';
import { bindFileIdentity, getFileIdentity } from '../../contexts/fileIdentity';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';

jest.mock('../../workers/workerClient', () => ({
  getNetlogEventDetailInWorker: jest.fn(),
  getNetlogRawEvidenceMetadataInWorker: jest.fn(),
  getNetlogRawEvidenceStructureInWorker: jest.fn(),
  queryNetlogRawEvidenceEventsInWorker: jest.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function metadata(marker: string): NetlogRawEvidenceMetadataValueView {
  return { key: 'constants', byteStart: 9, byteEnd: 80, value: { marker } };
}

function eventRow(eventId: number): NetlogEventRow {
  return {
    eventId, time: 7, typeId: 1, typeName: 'TEST_EVENT',
    sourceId: 42, sourceTypeId: 1, sourceTypeName: 'URL_REQUEST',
    phase: 0, phaseName: 'PHASE_NONE', hasError: false,
    byteStart: 200, byteEnd: 300,
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getNetlogRawEvidenceStructureInWorker).mockResolvedValue({
    topLevelNodes: [{
      key: 'constants', label: 'constants', kind: 'metadata',
      available: true, description: '原始常量', byteStart: 9, byteEnd: 80,
    }],
    evidenceGaps: [],
  });
  jest.mocked(queryNetlogRawEvidenceEventsInWorker).mockImplementation(async request => ({
    analysisId: request.analysisId, page: request.page ?? 1, pageSize: request.pageSize ?? 100,
    total: 201, rows: [eventRow((request.page ?? 1) === 1 ? 7 : 107)],
  }));
  jest.mocked(getNetlogEventDetailInWorker).mockResolvedValue({ marker: 'current-event-7' });
  jest.mocked(getNetlogRawEvidenceMetadataInWorker).mockResolvedValue(metadata('current-metadata'));
});

async function openMetadata() {
  fireEvent.click(await screen.findByRole('button', { name: '查看 raw' }));
}

async function openEvent() {
  fireEvent.click(await screen.findByRole('button', { name: /^查\s*看$/ }));
}

function closeDetail() {
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
}

function expectDetail(title: string, value: unknown) {
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveAccessibleName(title);
  // Raw JSON formatting and its preformatted container are the behavior under test.
  // eslint-disable-next-line testing-library/no-node-access
  expect(dialog.querySelector('pre')?.textContent).toBe(JSON.stringify(value, null, 2));
}

it('keeps Event #7 title and original body when closed metadata succeeds last', async () => {
  const old = deferred<NetlogRawEvidenceMetadataValueView>();
  const current = deferred<unknown>();
  jest.mocked(getNetlogRawEvidenceMetadataInWorker).mockReturnValueOnce(old.promise);
  jest.mocked(getNetlogEventDetailInWorker).mockReturnValueOnce(current.promise);
  render(<DatasetRawEvidenceExplorer analysisId="dataset-a" />);
  await openMetadata();
  closeDetail();
  await openEvent();
  const event = { marker: 'current-event-7', source: { id: 42 }, phase: 0 };
  await act(async () => { current.resolve(event); });
  expectDetail('event#7 TEST_EVENT', event);
  await act(async () => { old.resolve(metadata('late-metadata')); });
  expectDetail('event#7 TEST_EVENT', event);
  expect(getNetlogEventDetailInWorker).toHaveBeenCalledWith({ analysisId: 'dataset-a', eventId: 7 });
  expect(getNetlogRawEvidenceMetadataInWorker).toHaveBeenCalledWith({ analysisId: 'dataset-a', key: 'constants' });
});

it('ignores late event failures after a newer metadata selection', async () => {
  const old = deferred<unknown>();
  jest.mocked(getNetlogEventDetailInWorker).mockReturnValueOnce(old.promise);
  render(<DatasetRawEvidenceExplorer analysisId="dataset-a" />);
  await openEvent();
  // The same mounted controls select a newer detail without relying on close.
  await openMetadata();
  await waitFor(() => expectDetail('constants raw JSON', metadata('current-metadata')));
  await act(async () => { old.reject(new Error('late-event-failure')); });
  expectDetail('constants raw JSON', metadata('current-metadata'));
});

it.each(['success', 'failure'] as const)(
  'invalidates pending metadata on Dataset switch even without a newer read (%s)',
  async outcome => {
    const old = deferred<NetlogRawEvidenceMetadataValueView>();
    jest.mocked(getNetlogRawEvidenceMetadataInWorker).mockReturnValueOnce(old.promise);
    const view = render(<DatasetRawEvidenceExplorer analysisId="dataset-a" />);
    await openMetadata();
    view.rerender(<DatasetRawEvidenceExplorer analysisId="dataset-b" />);
    await act(async () => {
      if (outcome === 'success') old.resolve(metadata('old-dataset-metadata'));
      else old.reject(new Error('old-dataset-failure'));
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await openEvent();
    await waitFor(() => expectDetail('event#7 TEST_EVENT', { marker: 'current-event-7' }));
    expect(getNetlogEventDetailInWorker).toHaveBeenLastCalledWith({ analysisId: 'dataset-b', eventId: 7 });
  },
);

it.each(['success', 'failure'] as const)(
  'ignores an old Dataset event after current metadata completes (%s)',
  async outcome => {
    const old = deferred<unknown>();
    jest.mocked(getNetlogEventDetailInWorker).mockReturnValueOnce(old.promise);
    const view = render(<DatasetRawEvidenceExplorer analysisId="dataset-a" />);
    await openEvent();
    view.rerender(<DatasetRawEvidenceExplorer analysisId="dataset-b" />);
    await openMetadata();
    await waitFor(() => expectDetail('constants raw JSON', metadata('current-metadata')));
    await act(async () => {
      if (outcome === 'success') old.resolve({ marker: 'old-dataset-event' });
      else old.reject(new Error('old-dataset-event-failure'));
    });
    expectDetail('constants raw JSON', metadata('current-metadata'));
  },
);

it('retains byte ranges, paging and the original Event ID on page two', async () => {
  jest.mocked(getNetlogEventDetailInWorker).mockResolvedValue({ marker: 'original-event-107' });
  render(<DatasetRawEvidenceExplorer analysisId="dataset-a" />);
  await screen.findByText('200-300');
  expect(screen.getByText('9-80')).toBeInTheDocument();
  fireEvent.click(screen.getByTitle('2'));
  await waitFor(() => expect(queryNetlogRawEvidenceEventsInWorker).toHaveBeenLastCalledWith({
    analysisId: 'dataset-a', page: 2, pageSize: 100,
  }));
  await screen.findByText('107');
  await openEvent();
  await waitFor(() => expectDetail('event#107 TEST_EVENT', { marker: 'original-event-107' }));
  expect(getNetlogEventDetailInWorker).toHaveBeenLastCalledWith({ analysisId: 'dataset-a', eventId: 107 });
});

it.each(['metadata', 'event'] as const)(
  'ignores a closed %s read without a newer selection',
  async kind => {
    const oldMetadata = deferred<NetlogRawEvidenceMetadataValueView>();
    const oldEvent = deferred<unknown>();
    jest.mocked(getNetlogRawEvidenceMetadataInWorker).mockReturnValueOnce(oldMetadata.promise);
    jest.mocked(getNetlogEventDetailInWorker).mockReturnValueOnce(oldEvent.promise);
    render(<DatasetRawEvidenceExplorer analysisId="dataset-a" />);
    if (kind === 'metadata') await openMetadata();
    else await openEvent();
    closeDetail();
    await act(async () => {
      if (kind === 'metadata') oldMetadata.resolve(metadata('closed-metadata'));
      else oldEvent.reject(new Error('closed-event-failure'));
    });
    // Ant keeps closed modal content mounted; it must not accept a late write.
    // Ant keeps closed modal content mounted; verify the raw detail body did not change late.
    // eslint-disable-next-line testing-library/no-node-access
    expect(document.querySelector('.raw-evidence-detail pre')?.textContent).toBe('读取中...');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  },
);

it.each(['success', 'failure'] as const)(
  'invalidates old detail when file identity changes with the same Dataset ID (%s)',
  async outcome => {
    const first = {};
    const second = {};
    bindFileIdentity(first, { fileKey: 'raw-file', fileRevision: 1 });
    bindFileIdentity(second, { fileKey: 'raw-file', fileRevision: 2 });
    const old = deferred<unknown>();
    jest.mocked(getNetlogEventDetailInWorker).mockReturnValueOnce(old.promise);
    const view = render(<DatasetRawEvidenceExplorer analysisId="dataset-a" result={first} />);
    await openEvent();
    view.rerender(<DatasetRawEvidenceExplorer analysisId="dataset-a" result={second} />);
    await act(async () => {
      if (outcome === 'success') old.resolve({ marker: 'expired-file' });
      else old.reject(new Error('expired-file-failure'));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await openMetadata();
    await waitFor(() => expectDetail('constants raw JSON', metadata('current-metadata')));
  },
);

function ExpireFile({ result }: { result: object }) {
  const { setFiles } = useNavigation();
  return <button onClick={() => {
    setFiles({ netlog: { ...getFileIdentity(result), fileRevision: 2 } });
  }}>替换文件修订</button>;
}

it.each(['success', 'failure'] as const)(
  'checks current file registration before accepting a pending metadata result (%s)',
  async outcome => {
    const result = {};
    bindFileIdentity(result, { fileKey: 'registered-raw-file', fileRevision: 1 });
    const old = deferred<NetlogRawEvidenceMetadataValueView>();
    jest.mocked(getNetlogRawEvidenceMetadataInWorker).mockReturnValueOnce(old.promise);
    render(
      <NavigationProvider>
        <ExpireFile result={result} />
        <DatasetRawEvidenceExplorer analysisId="dataset-a" result={result} />
      </NavigationProvider>,
    );
    await openMetadata();
    fireEvent.click(screen.getByText('替换文件修订'));
    await act(async () => {
      if (outcome === 'success') old.resolve(metadata('expired-registration'));
      else old.reject(new Error('expired-registration-failure'));
    });
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAccessibleName('constants raw JSON');
    // This checks the content held by Ant's modal body during its close transition.
    // eslint-disable-next-line testing-library/no-node-access
    expect(dialog.querySelector('pre')?.textContent).toBe('读取中...');
  },
);
