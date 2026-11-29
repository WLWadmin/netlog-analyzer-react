import { fireEvent, render, screen, within } from '@testing-library/react';
import ResultNavigation from './ResultNavigation';
import userEvent from '@testing-library/user-event';

it('keeps all reports selectable by identity, including duplicate and long filenames', async () => {
  const first = jest.fn();
  const second = jest.fn();
  const name = `${'long-file-'.repeat(20)}.har`;
  const files = [
    { key: 'first:har', name, type: 'har' as const, open: first },
    { key: 'second:har', name, type: 'har' as const, open: second },
    ...Array.from({ length: 30 }, (_, index) => ({ key: `file:${index}`, name: `${index}.json`, type: 'netlog' as const, open: jest.fn() })),
  ];
  render(<ResultNavigation files={files} currentKey="first:har" onHome={jest.fn()} />);
  const list = screen.getByRole('navigation', { name: '已解析文件' });
  expect(within(list).getAllByRole('button')).toHaveLength(32);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('navigation', { name: '解析结果' })).toHaveTextContent(name);
  await userEvent.tab();
  await userEvent.tab();
  expect(within(list).getByRole('button', { name: `${name} · HAR · 文件 1` })).toHaveFocus();
  fireEvent.click(within(list).getByRole('button', { name: `${name} · HAR · 文件 2` }));
  expect(second).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
});

it('marks the current file, blocks unavailable reports and restores keyboard focus after switching', async () => {
  const focusRequest = { current: false };
  const open = jest.fn();
  const files = [
    { key: 'first:har', name: 'first.har', type: 'har' as const, open },
    { key: 'second:netlog', name: 'second.json', type: 'netlog' as const, open },
    { key: 'released:har', name: 'released.har', type: 'har' as const, open, disabled: true },
  ];
  const view = (currentKey: string) =>
    <ResultNavigation files={files} currentKey={currentKey} onHome={jest.fn()} focusRequest={focusRequest} />;
  const { rerender } = render(view('first:har'));
  expect(screen.getByRole('button', { name: 'first.har · HAR' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('button', { name: 'released.har · HAR' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: 'second.json · NetLog' }));
  expect(open).toHaveBeenCalledTimes(1);
  rerender(view('second:netlog'));
  expect(screen.getByRole('button', { name: 'second.json · NetLog' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('button', { name: 'second.json · NetLog' })).toHaveFocus();
  expect(focusRequest.current).toBe(false);
});
