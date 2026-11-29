import '@testing-library/jest-dom';
import {
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ResponsiveRequestDetail from './ResponsiveRequestDetail';

jest.mock('antd', () => ({
  Button: ({
    children,
    icon,
    onClick,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: ReactNode }) => (
    <button type="button" onClick={onClick} {...props}>{icon}{children}</button>
  ),
  Drawer: ({
    open,
    title,
    onClose,
    afterOpenChange,
    keyboard,
    children,
  }: {
    open: boolean;
    title: ReactNode;
    onClose(): void;
    afterOpenChange?(open: boolean): void;
    keyboard?: boolean;
    children: ReactNode;
  }) => {
    if (!open) return null;
    const close = () => {
      onClose();
      afterOpenChange?.(false);
    };
    return (
      <div
        role="dialog"
        aria-label={String(title)}
        data-keyboard={String(keyboard)}
        onKeyDown={event => {
          if (keyboard && event.key === 'Escape') close();
        }}
      >
        <button
          type="button"
          aria-label="关闭请求详情"
          onClick={close}
        >
          关闭
        </button>
        {children}
      </div>
    );
  },
}));

jest.mock('@ant-design/icons', () => ({
  CloseOutlined: () => <span aria-hidden="true" />,
}));

function setViewportMatches(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: jest.fn().mockReturnValue({
      matches,
      media: '(min-width: 1152px)',
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
    }),
  });
}

function Harness() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fallbackRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>打开详情</button>
      <div ref={fallbackRef} tabIndex={-1}>请求列表</div>
      <ResponsiveRequestDetail
        open={open}
        title="请求详情"
        ariaLabel="请求详情"
        triggerRef={triggerRef}
        fallbackFocusRef={fallbackRef}
        onClose={() => setOpen(false)}
      >
        详情内容
      </ResponsiveRequestDetail>
    </>
  );
}

describe('ResponsiveRequestDetail', () => {
  it('uses an inline complementary panel on wide workspaces and restores trigger focus', async () => {
    setViewportMatches(true);
    render(<Harness />);

    const trigger = screen.getByRole('button', { name: '打开详情' });
    fireEvent.click(trigger);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const panel = screen.getByRole('complementary', { name: '请求详情' });
    expect(panel).toBeInTheDocument();

    await waitFor(() => expect(panel).toHaveFocus());
    fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('uses a modal drawer on narrow workspaces and restores fallback focus when the trigger is gone', async () => {
    setViewportMatches(false);

    function RemovedTriggerHarness() {
      const [open, setOpen] = useState(false);
      const [showTrigger, setShowTrigger] = useState(true);
      const triggerRef = useRef<HTMLButtonElement>(null);
      const fallbackRef = useRef<HTMLDivElement>(null);
      return (
        <>
          {showTrigger ? (
            <button
              ref={triggerRef}
              type="button"
              onClick={() => {
                setOpen(true);
                setShowTrigger(false);
              }}
            >
              打开详情
            </button>
          ) : null}
          <div ref={fallbackRef} tabIndex={-1}>请求列表</div>
          <ResponsiveRequestDetail
            open={open}
            title="请求详情"
            ariaLabel="请求详情"
            triggerRef={triggerRef}
            fallbackFocusRef={fallbackRef}
            onClose={() => setOpen(false)}
          >
            详情内容
          </ResponsiveRequestDetail>
        </>
      );
    }

    render(<RemovedTriggerHarness />);
    fireEvent.click(screen.getByRole('button', { name: '打开详情' }));
    expect(screen.getByRole('dialog', { name: '请求详情' })).toBeInTheDocument();

    const dialog = screen.getByRole('dialog', { name: '请求详情' });
    expect(dialog).toHaveAttribute('data-keyboard', 'true');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.getByText('请求列表')).toHaveFocus());
  });
});
