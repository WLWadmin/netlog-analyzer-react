import { createContext, useContext, useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import ResponsiveRequestDetail from './ResponsiveRequestDetail';

export const WorkbenchDetailContext = createContext<{
  host: HTMLDivElement | null;
  owner?: string;
  setOpen: (id: string, open: boolean) => void;
} | undefined>(undefined);

export default function WorkbenchDetail({ open, onClose, triggerRef, children }: {
  open: boolean;
  onClose(): void;
  triggerRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const slot = useContext(WorkbenchDetailContext);
  const setOpen = slot?.setOpen;
  const id = useId();
  const fallback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setOpen?.(id, open);
    return () => setOpen?.(id, false);
  }, [id, open, setOpen]);
  if (!open || (slot && slot.owner !== id)) return null;
  const closeAndRestore = () => {
    const trigger = triggerRef.current;
    onClose();
    window.setTimeout(() => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    }, 0);
  };
  const panel = <ResponsiveRequestDetail open={open} title="诊断证据复核"
    ariaLabel="诊断证据复核" triggerRef={triggerRef} fallbackFocusRef={fallback}
    onClose={closeAndRestore}>{children}</ResponsiveRequestDetail>;
  return slot?.host ? createPortal(panel, slot.host) : <div ref={fallback} tabIndex={-1}>{panel}</div>;
}
