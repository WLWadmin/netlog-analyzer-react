import { useEffect, useMemo, useRef } from 'react';
import { Alert, Button } from 'antd';
import type { HarAnalysisResult } from '../../harParser';
import { getHarRequestIssue } from '../../diagnosis/shared/harRequestIssue';
import { manualTargetFromUrl } from '../../diagnosis/shared/manualVerification';
import { useNavigation } from '../../contexts/NavigationContext';
import { getFileIdentity, sameFileIdentity } from '../../contexts/fileIdentity';
import { useFileViewPosition, useFileViewState } from '../../contexts/useFileViewState';
import ManualVerificationGuide from '../shared/ManualVerificationGuide';
import '../shared/FinalDiagnosisFlow.css';

interface Props {
  result: HarAnalysisResult;
  onOpenRequests?: () => void;
}

export default function HarNoviceDiagnosisOverview({ result, onOpenRequests }: Props) {
  const viewRef = useRef<HTMLDivElement>(null);
  const [control, setControl] = useFileViewState<'paused' | 'stopped' | undefined>(
    result, 'har-terminal-guide', 'control', undefined,
  );
  useFileViewPosition(result, 'har-diagnosis', viewRef);
  const { navigateTo, intent } = useNavigation();

  const problemDomains = useMemo(() => {
    const domains = new Map<string, number[]>();
    for (const entry of result.entries) {
      const hostname = manualTargetFromUrl(entry.url);
      if (!hostname) continue;
      const issue = getHarRequestIssue(entry);
      if (issue.severity !== 'warning' && issue.severity !== 'critical') continue;
      const requests = domains.get(hostname) ?? [];
      requests.push(entry.id);
      domains.set(hostname, requests);
    }
    return [...domains.entries()].sort((left, right) => right[1].length - left[1].length);
  }, [result.entries]);

  useEffect(() => {
    if (intent?.fileType === 'har' && intent.tab === 'requests'
      && (!intent.targetFile || sameFileIdentity(intent.targetFile, getFileIdentity(result)))) onOpenRequests?.();
  }, [intent, result, onOpenRequests]);

  return <div ref={viewRef} className="novice-troubleshooting-flow">
    <ManualVerificationGuide owner={result} category="connect" netlogWorkbench disabled={Boolean(control)}
      defaultTarget={problemDomains[0]?.[0]} onWorse={() => setControl('paused')}
      targetOptions={problemDomains.map(([hostname, requestIds]) => ({
        hostname,
        openRequests: () => navigateTo({
          tab: 'requests',
          fileType: 'har',
          targetFile: getFileIdentity(result),
          source: 'har-problem-domain',
          filters: { requestIds, requestId: requestIds[0] },
          highlight: { requestIds },
          scrollTo: { type: 'request', id: requestIds[0] },
        }),
      }))} />
    <div className="novice-flow-outcomes">
      <Button disabled={Boolean(control)} onClick={() => setControl('paused')}>暂停引导</Button>
      {control === 'paused' && <Button onClick={() => setControl(undefined)}>恢复引导</Button>}
      <Button danger disabled={control === 'stopped'} onClick={() => setControl('stopped')}>停止引导</Button>
    </div>
    {control && <Alert type="warning" title={control === 'paused' ? '引导已暂停' : '引导已停止'}
      description="若终端命令还在运行，请在终端按 Ctrl+C 停止。" />}
  </div>;
}
