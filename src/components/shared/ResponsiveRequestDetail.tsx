import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Button, Drawer } from 'antd';
import { CloseOutlined } from '@ant-design/icons';

const WIDE_DETAIL_QUERY = '(min-width: 1152px)';

function getMediaQueryList(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return window.matchMedia(WIDE_DETAIL_QUERY);
}

function useWideDetailLayout() {
  const [isWide, setIsWide] = useState(() => getMediaQueryList()?.matches ?? false);

  useEffect(() => {
    const mediaQuery = getMediaQueryList();
    if (!mediaQuery) return;
    const update = () => setIsWide(mediaQuery.matches);
    update();
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', update);
      return () => mediaQuery.removeEventListener('change', update);
    }
    mediaQuery.addListener(update);
    return () => mediaQuery.removeListener(update);
  }, []);

  return isWide;
}

interface ResponsiveRequestDetailProps {
  open: boolean;
  title: ReactNode;
  ariaLabel: string;
  triggerRef: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onClose(): void;
  children: ReactNode;
}

const ResponsiveRequestDetail: React.FC<ResponsiveRequestDetailProps> = ({
  open,
  title,
  ariaLabel,
  triggerRef,
  fallbackFocusRef,
  onClose,
  children,
}) => {
  const isWide = useWideDetailLayout();
  const wasOpen = useRef(open);
  const inlinePanelRef = useRef<HTMLElement>(null);
  const restoreFocus = useCallback(() => {
    const trigger = triggerRef.current;
    const target = trigger?.isConnected ? trigger : fallbackFocusRef?.current;
    if (!target?.isConnected) return;
    window.setTimeout(() => target.focus({ preventScroll: true }), 0);
  }, [fallbackFocusRef, triggerRef]);

  useEffect(() => {
    if (wasOpen.current && !open && isWide) restoreFocus();
    wasOpen.current = open;
  }, [isWide, open, restoreFocus]);

  useEffect(() => {
    if (!open || !isWide) return;
    window.setTimeout(() => inlinePanelRef.current?.focus({ preventScroll: true }), 0);
  }, [isWide, open]);

  if (isWide) {
    return open ? (
      <aside
        ref={inlinePanelRef}
        className="responsive-request-detail responsive-request-detail--inline"
        aria-label={ariaLabel}
        tabIndex={-1}
        onKeyDown={event => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
      >
        <div className="responsive-request-detail__header">
          <div className="responsive-request-detail__title">{title}</div>
          <Button
            type="text"
            icon={<CloseOutlined />}
            aria-label={`关闭${ariaLabel}`}
            title={`关闭${ariaLabel}`}
            onClick={onClose}
            style={{ minWidth: 44, minHeight: 44 }}
          />
        </div>
        <div className="responsive-request-detail__body">{children}</div>
      </aside>
    ) : null;
  }

  return (
    <Drawer
      open={open}
      title={title}
      placement="right"
      size="min(960px, 96vw)"
      keyboard
      maskClosable
      destroyOnHidden
      closeIcon={<CloseOutlined aria-label={`关闭${ariaLabel}`} />}
      styles={{
        header: {
          borderBottom: '1px solid var(--border-color)',
          background: 'var(--bg-elevated)',
        },
        body: {
          padding: '0 24px 24px',
          background: 'var(--bg-elevated)',
        },
        close: {
          width: 44,
          height: 44,
        },
      }}
      onClose={onClose}
      afterOpenChange={visible => {
        if (!visible) restoreFocus();
      }}
    >
      {children}
    </Drawer>
  );
};

export default ResponsiveRequestDetail;
