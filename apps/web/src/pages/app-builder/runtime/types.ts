import type { Scope } from '@shared/appbuilder-expr';
import type { AppComponent } from '@shared/appbuilder';
import type { ReactNode } from 'react';
import type { AppRuntime } from './store';

export interface RenderProps {
  comp: AppComponent;
  /** Props with templates rendered (see evalProps). */
  props: Record<string, unknown>;
  rt: AppRuntime;
  scope: Scope;
  /** The grid of a container's children (the tab key for tabs). */
  children: (slot?: string | null) => ReactNode;
  /** Drawn on the editor canvas: links don't navigate and nothing auto-focuses. */
  design: boolean;
}

export type Renderer = (p: RenderProps) => ReactNode;
