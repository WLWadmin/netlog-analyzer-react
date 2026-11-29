import { createContext, useContext, type ReactNode } from 'react';

// Reuse the source result identity for reading controls across lazy-page remounts.
const DiagnosisReadingContext = createContext<object | undefined>(undefined);
export const DiagnosisReadingProvider = ({ owner, children }: { owner?: object; children: ReactNode }) => (
  <DiagnosisReadingContext.Provider value={owner}>{children}</DiagnosisReadingContext.Provider>
);
export const useDiagnosisReadingOwner = (fallback: object) => useContext(DiagnosisReadingContext) ?? fallback;
