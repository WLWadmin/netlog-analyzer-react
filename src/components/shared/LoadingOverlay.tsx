import React, { useEffect, useRef } from 'react';
import { Progress, Spin } from 'antd';
import { LoadingOutlined } from '@ant-design/icons';
import './loadingOverlay.css';

interface LoadingOverlayProps {
  visible: boolean;
  progress?: number;
  phase?: string;
  message?: string;
}

export const LoadingOverlay: React.FC<LoadingOverlayProps> = ({
  visible,
  progress,
  phase,
  message,
}) => {
  const overlayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!visible) return;
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const overlay = overlayRef.current;
    const backgroundElements = Array.from(overlay?.parentElement?.children ?? [])
      .filter((element): element is HTMLElement => (
        element instanceof HTMLElement && element !== overlay
      ));
    const previousInert = backgroundElements.map(element => [element, element.inert] as const);

    backgroundElements.forEach((element) => {
      element.inert = true;
    });

    const keepFocusInOverlay = (event: FocusEvent) => {
      if (overlay && event.target instanceof Node && !overlay.contains(event.target)) {
        overlay.focus();
      }
    };
    document.addEventListener('focusin', keepFocusInOverlay);
    overlayRef.current?.focus();

    return () => {
      document.removeEventListener('focusin', keepFocusInOverlay);
      previousInert.forEach(([element, inert]) => {
        element.inert = inert;
      });
      if (previousFocus?.isConnected) {
        previousFocus.focus();
        return;
      }
      const fallback = document.querySelector<HTMLElement>('.app-header-theme-toggle, .app-shell, main');
      if (fallback) {
        const previousTabIndex = fallback.getAttribute('tabindex');
        fallback.tabIndex = -1;
        fallback.focus();
        if (previousTabIndex === null) {
          fallback.removeAttribute('tabindex');
        } else {
          fallback.setAttribute('tabindex', previousTabIndex);
        }
      }
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <div
      ref={overlayRef}
      className="loading-overlay"
      role="dialog"
      aria-modal="true"
      aria-busy="true"
      aria-label={phase || '正在处理'}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          event.preventDefault();
        }
      }}
    >
      <div className="loading-overlay__indicator" aria-hidden="true">
        <Spin indicator={<LoadingOutlined spin />} />
      </div>
      <div className="loading-overlay__content">
        <div role="status" aria-live="polite" aria-atomic="true">
          <div className="loading-overlay__phase">
            {phase || '正在处理...'}
          </div>
          <div className="loading-overlay__message">
            {message || '请稍候...'}
          </div>
        </div>
        {progress !== undefined && (
          <Progress
            percent={progress}
            strokeColor="var(--color-primary)"
            railColor="var(--bg-elevated)"
            showInfo={false}
            className="loading-overlay__progress"
          />
        )}
      </div>
    </div>
  );
};
