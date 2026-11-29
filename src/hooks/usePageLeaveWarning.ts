import { useEffect } from 'react';

/** Native browsers may suppress this reminder; no session backup is created. */
export function usePageLeaveWarning(hasAnalysis: boolean): void {
  useEffect(() => {
    if (!hasAnalysis) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasAnalysis]);
}
