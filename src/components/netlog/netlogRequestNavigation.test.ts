import type { URLRequest } from '../../parsers/netlog/parser';
import { resolveNetlogRequestTarget } from './netlogRequestNavigation';

function request(id: number, startTime: number): URLRequest {
  return {
    id,
    url: `https://example.test/${id}`,
    method: 'GET',
    startTime,
    duration: 10,
    status: 'success',
    events: [],
    timeline: {},
    resolvedIp: null,
    remoteIp: null,
  };
}

describe('resolveNetlogRequestTarget', () => {
  const requests = [request(20, 200), request(10, 100)];

  it('按真实 requestId 精确解析排序后的位置', () => {
    expect(resolveNetlogRequestTarget(requests, {
      tab: 'requests',
      fileType: 'netlog',
      filters: { requestId: 20 },
    })).toMatchObject({
      status: 'found',
      requestId: 20,
      sortedIndex: 1,
      request: { id: 20 },
    });
  });

  it('目标不存在时不回退到第一条请求', () => {
    expect(resolveNetlogRequestTarget(requests, {
      tab: 'requests',
      fileType: 'netlog',
      filters: { requestId: 404 },
    })).toEqual({ status: 'missing', requestId: 404 });
  });

  it('多目标高亮不冒充精确选择', () => {
    expect(resolveNetlogRequestTarget(requests, {
      tab: 'requests',
      fileType: 'netlog',
      highlight: { requestIds: [10, 20] },
    })).toEqual({ status: 'none' });
  });
});
