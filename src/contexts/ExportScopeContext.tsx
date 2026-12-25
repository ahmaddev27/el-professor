import { createContext, useContext, type ReactNode } from 'react';

/**
 * Whose file an export is. A platform panel list is not a company's document,
 * so it carries no letterhead even while a support session has one loaded.
 */
export type ExportScope = 'company' | 'platform';

const ExportScopeContext = createContext<ExportScope>('company');

export function ExportScopeProvider({ scope, children }: { scope: ExportScope; children: ReactNode }) {
  return <ExportScopeContext.Provider value={scope}>{children}</ExportScopeContext.Provider>;
}

export function useExportScope(): ExportScope {
  return useContext(ExportScopeContext);
}
