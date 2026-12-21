import { createContext, useContext } from 'react';
import type { WorkflowDefinition, WorkflowOptions } from '@shared/workflows';

export interface BuilderState {
  def: WorkflowDefinition;
  options: WorkflowOptions | undefined;
  isAdmin: boolean;
}

export const BuilderContext = createContext<BuilderState | null>(null);

export function useBuilder(): BuilderState {
  const ctx = useContext(BuilderContext);
  if (!ctx) throw new Error('useBuilder() used outside of the workflow builder');
  return ctx;
}
