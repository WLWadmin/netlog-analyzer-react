import type { URLRequest } from '../../parsers/netlog/parser';
import type { NavigationIntent } from '../../contexts/NavigationContext';

export type NetlogRequestTargetResolution =
  | { status: 'none' }
  | { status: 'found'; requestId: number; request: URLRequest; sortedIndex: number }
  | { status: 'missing'; requestId: number };

function requestedId(intent: NavigationIntent): number | undefined {
  if (intent.filters?.requestId !== undefined) return intent.filters.requestId;
  if (intent.scrollTo?.type === 'request' && /^\d+$/.test(String(intent.scrollTo.id))) return Number(intent.scrollTo.id);
  if (intent.filters?.requestIds?.length === 1) return intent.filters.requestIds[0];
  if (intent.highlight?.requestIds?.length === 1) return intent.highlight.requestIds[0];
  return undefined;
}

export function resolveNetlogRequestTarget(
  requests: URLRequest[],
  intent: NavigationIntent,
): NetlogRequestTargetResolution {
  const requestId = requestedId(intent);
  if (requestId === undefined) return { status: 'none' };

  const sorted = [...requests].sort((a, b) => a.startTime - b.startTime);
  const sortedIndex = sorted.findIndex(request => request.id === requestId);
  if (sortedIndex < 0) return { status: 'missing', requestId };

  return {
    status: 'found',
    requestId,
    request: sorted[sortedIndex],
    sortedIndex,
  };
}
