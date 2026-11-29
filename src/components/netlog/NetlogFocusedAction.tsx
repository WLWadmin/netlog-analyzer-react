import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { Button, Checkbox } from 'antd';
import { useFileViewState } from '../../contexts/useFileViewState';
import type { DiagnosticRole, FinalAction, FinalConclusion, FinalDiagnosisSummary } from '../../diagnosis/shared';
import {
  buildTroubleshootingPlan, continueTroubleshootingSession, correctLastTroubleshootingOutcome,
  createTroubleshootingSession, currentTroubleshootingStep, recordTroubleshootingOutcome,
  type TroubleshootingOutcome,
} from '../../diagnosis/shared/troubleshootingSop';
import { useDiagnosisReadingOwner } from '../shared/DiagnosisReadingContext';

interface Props {
  summary: FinalDiagnosisSummary;
  conclusion: FinalConclusion;
  useLightRetest: boolean;
  onCopyHandoff?: (action: string, observation: string) => void;
  onRecordTextChange?: (conclusionId: string, record: string) => void;
}

const outcomeLabels: Record<TroubleshootingOutcome | 'skipped', string> = {
  improved: '本次复测恢复',
  unchanged: '本次复测无改善',
  worse: '本次复测变差',
  skipped: '跳过，未执行',
};
const ownerLabels: Record<DiagnosticRole, string> = {
  user: '用户 / 一线支持',
  it: 'IT / 网络管理员',
  backend: '服务端研发',
  frontend: '前端研发',
};

function lightweightRetest(id: string): FinalAction {
  return {
    id: `${id}:retry-once`,
    title: '再试一次刚才的页面操作',
    detail: '如果刚才的操作可以安全重复，请用原来的方式再试一次。不能安全重复时，直接把摘要交给支持人员。',
    expectedResult: '看同一个页面或功能这次是否恢复正常。',
    priority: 1,
    risk: 'safe',
  };
}

function focusedPlan(summary: FinalDiagnosisSummary, conclusion: FinalConclusion, priority: FinalAction | undefined, canAct: boolean) {
  const actions = canAct && priority ? [priority] : [];
  return buildTroubleshootingPlan({
    ...summary,
    headline: [conclusion],
    actionPlan: [{ role: 'user', title: ownerLabels.user, priority: 1, actions }],
  });
}

export default function NetlogFocusedAction({ summary, conclusion, useLightRetest, onCopyHandoff, onRecordTextChange }: Props) {
  const owner = useDiagnosisReadingOwner(summary);
  const primary = useMemo(() => useLightRetest ? lightweightRetest(conclusion.id) : conclusion.primaryAction, [useLightRetest, conclusion]);
  const role = useLightRetest ? 'user' : summary.expertCards.find(card => card.id === primary?.sourceCardId)
    ?.actions.find(action => action.title === primary?.title)?.role;
  const plan = useMemo(
    () => focusedPlan(summary, conclusion, primary, role === 'user' && primary?.risk !== 'sensitive'),
    [summary, conclusion, primary, role],
  );
  const initial = useMemo(() => createTroubleshootingSession(plan), [plan]);
  const actionKey = `${conclusion.id}:${primary?.id ?? 'handoff'}`;
  const [session, setSession] = useFileViewState(owner, 'netlog-priority-actions', actionKey, initial);
  const [handoff, setHandoff] = useFileViewState(owner, 'netlog-priority-actions', `${actionKey}:handoff`, false);
  const step = currentTroubleshootingStep(plan, session);
  const [approvedStepId, setApprovedStepId] = useState<string>();
  useLayoutEffect(() => setApprovedStepId(undefined), [owner, actionKey, step?.id]);
  const observation = session.history.map(item =>
    `${plan.steps[item.stepIndex]?.actionTitle ?? '验证'} · ${outcomeLabels[item.outcome]}${item.rollbackConfirmed ? ' · 已回退' : ''}`,
  ).join('\n') || '尚未执行复测。';
  const record = session.history.length ? `${conclusion.title} · ${observation}` : '';
  useEffect(() => onRecordTextChange?.(conclusion.id, record), [conclusion.id, record, onRecordTextChange]);

  if (handoff || session.state === 'HANDOFF_READY' || !step) {
    return <section className="netlog-problems__action">
      <h4>下一步</h4>
      <p><strong>转交给{role && role !== 'user' ? ownerLabels[role] : '支持人员'}</strong></p>
      <p>{session.history.length ? outcomeLabels[session.history[session.history.length - 1].outcome] : '摘要包含当前判断和可定位的原证据。'}</p>
      {role && role !== 'user' && primary && <p>{primary.detail}</p>}
      {onCopyHandoff && <Button type="primary" size="small" onClick={() => onCopyHandoff(primary?.title ?? '转交复核', observation)}>复制转交摘要</Button>}
      {session.history.length > 0 && <Button type="link" size="small" onClick={() => {
        setHandoff(false);
        setApprovedStepId(undefined);
        setSession(correctLastTroubleshootingOutcome);
      }}>更正复测结果</Button>}
      {handoff && !session.history.length && <Button type="link" size="small" onClick={() => setHandoff(false)}>返回复测</Button>}
    </section>;
  }

  const requiresApproval = step.sourceAction.risk === 'needs-approval';
  return <section className="netlog-problems__action">
    <h4>下一步验证</h4>
    {session.state === 'ACTION_PENDING' ? <>
      <p><strong>{step.actionTitle}</strong><span className="netlog-problems__action-role"> · {ownerLabels.user}</span></p>
      <p>{step.actionDetail}</p>
      {!useLightRetest && <p><strong>操作前提</strong> · {step.prerequisite}</p>}
      <p><strong>看什么</strong> · {step.expectedObservation}</p>
      {step.rollback && <p><strong>怎么回退</strong> · {step.rollback}</p>}
      {requiresApproval && <Checkbox checked={approvedStepId === step.id} onChange={event => {
        setApprovedStepId(event.target.checked ? step.id : undefined);
      }}>已获准执行并记录原设置</Checkbox>}
      <div className="netlog-problems__action-buttons">
        {(['improved', 'unchanged', 'worse'] as const).map((outcome, index) => <Button key={outcome} size="small"
          disabled={requiresApproval && approvedStepId !== step.id}
          onClick={() => setSession(previous => recordTroubleshootingOutcome(plan, previous, outcome))}>
          {['恢复了', useLightRetest ? '仍然慢' : '无改善', '变差了'][index]}
        </Button>)}
        <Button size="small" type="link" onClick={() => setHandoff(true)}>直接转交</Button>
      </div>
    </> : <>
      <p role="status">{session.state === 'DIRECTION_SUPPORTED'
        ? '已记录本次复测恢复，原因仍按原证据判断。'
        : session.state === 'ROLLBACK_REQUIRED' ? step.rollback : '已记录无改善，可以继续这一问题的下一项验证。'}</p>
      {session.state === 'DIRECTION_SUPPORTED' && step.rollback && <p><strong>测试结束后</strong> · {step.rollback}</p>}
      {session.state !== 'DIRECTION_SUPPORTED' && <Button size="small" type="primary" onClick={() => {
        setApprovedStepId(undefined);
        setSession(continueTroubleshootingSession);
      }}>{session.state === 'ROLLBACK_REQUIRED' ? '确认已回退' : '继续下一步'}</Button>}
      <Button type="link" size="small" onClick={() => {
        setApprovedStepId(undefined);
        setSession(correctLastTroubleshootingOutcome);
      }}>更正复测结果</Button>
    </>}
  </section>;
}
