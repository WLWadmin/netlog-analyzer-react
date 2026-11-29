import { fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import RawEvidenceExplorer from './RawEvidenceExplorer';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { bindFileIdentity, getFileIdentity } from '../../contexts/fileIdentity';
import { qualityFixture } from '../../parsers/netlog/fixtures/fourPathFixtures';

jest.mock('../../workers/workerClient', () => ({ isWorkerSupported: () => false }));

const owner = {};
bindFileIdentity(owner, { fileKey: 'quality-raw', fileRevision: 1 });
function Jump({ eventId }: { eventId: number }) {
  const { navigateTo, setFiles } = useNavigation();
  useEffect(() => { setFiles({ netlog: getFileIdentity(owner) }); }, [setFiles]);
  return <button onClick={() => navigateTo({
    tab: 'raw', fileType: 'netlog', targetFile: getFileIdentity(owner),
    scrollTo: { type: 'event', id: eventId }, filters: { paramField: `$.events[${eventId}].source.id` },
  })}>定位坏事件</button>;
}

it('directly opens a quarantined original record and its field outside the accepted event list', async () => {
  render(<NavigationProvider><Jump eventId={5} /><RawEvidenceExplorer
    sourceType="netlog" result={owner} rawData={qualityFixture()} /></NavigationProvider>);
  fireEvent.click(screen.getByText('定位坏事件'));
  const original = await within(await screen.findByRole('dialog')).findByText(/原始 Event ID：5/);
  expect(original).toHaveTextContent('$.events[5].source.id');
  expect(original).toHaveTextContent('quarantined-original');
  expect(original).toHaveTextContent('"id": -1');
});

it('explicitly reports an expired original event position', async () => {
  render(<NavigationProvider><Jump eventId={99} /><RawEvidenceExplorer
    sourceType="netlog" result={owner} rawData={qualityFixture()} /></NavigationProvider>);
  fireEvent.click(screen.getByText('定位坏事件'));
  expect(await within(await screen.findByRole('dialog')).findByText('原始事件位置已失效，请从当前文件质量报告重新定位。')).toBeInTheDocument();
});
