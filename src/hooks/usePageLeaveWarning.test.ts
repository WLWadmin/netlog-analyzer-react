import { renderHook } from '@testing-library/react';
import { usePageLeaveWarning } from './usePageLeaveWarning';

it('requests a native reminder only while analysis is retained and cleans up on release/unmount', () => {
  const event = () => new Event('beforeunload', { cancelable: true });
  const { rerender, unmount } = renderHook(({ retained }) => usePageLeaveWarning(retained), { initialProps: { retained: false } });
  expect(window.dispatchEvent(event())).toBe(true);
  rerender({ retained: true });
  expect(window.dispatchEvent(event())).toBe(false);
  rerender({ retained: false });
  expect(window.dispatchEvent(event())).toBe(true);
  rerender({ retained: true });
  unmount();
  expect(window.dispatchEvent(event())).toBe(true);
});
