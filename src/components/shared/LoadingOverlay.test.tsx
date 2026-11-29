import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { LoadingOverlay } from './LoadingOverlay';

describe('LoadingOverlay', () => {
  it('does not render when inactive', () => {
    const { container } = render(<LoadingOverlay visible={false} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('announces the current processing phase without hiding status text', () => {
    render(
      <LoadingOverlay
        visible
        phase="正在解析请求"
        message="已读取事件并建立索引"
        progress={48}
      />,
    );

    expect(screen.getByRole('dialog', { name: '正在解析请求' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByText('正在解析请求')).toBeVisible();
    expect(screen.getByText('已读取事件并建立索引')).toBeVisible();
  });

  it('keeps keyboard focus in the blocking wait state and restores it on close', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const { rerender } = render(<LoadingOverlay visible phase="正在分析" />);
    const dialog = screen.getByRole('dialog', { name: '正在分析' });

    expect(dialog).toHaveFocus();
    expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(false);

    rerender(<LoadingOverlay visible={false} />);
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it('makes sibling content inert and recaptures focus moved by external logic', () => {
    const { rerender } = render(
      <>
        <button type="button">背景操作</button>
        <LoadingOverlay visible phase="正在分析" />
      </>,
    );
    const backgroundButton = screen.getByRole('button', { name: '背景操作' });
    const dialog = screen.getByRole('dialog', { name: '正在分析' });

    expect(backgroundButton.inert).toBe(true);
    backgroundButton.focus();
    expect(dialog).toHaveFocus();

    rerender(
      <>
        <button type="button">背景操作</button>
        <LoadingOverlay visible={false} />
      </>,
    );
    expect(screen.getByRole('button', { name: '背景操作' }).inert).toBe(false);
  });

  it('restores focus to an application fallback when the trigger is gone', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const { rerender } = render(
      <>
        <main className="app-shell">当前工作区</main>
        <LoadingOverlay visible phase="正在分析" />
      </>,
    );

    trigger.remove();
    rerender(
      <>
        <main className="app-shell">当前工作区</main>
        <LoadingOverlay visible={false} />
      </>,
    );

    expect(screen.getByText('当前工作区')).toHaveFocus();
  });
});
