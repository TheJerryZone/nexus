import type { Workspace } from '../workspace.ts';

export interface MountedDestination {
  destroy(): void;
}

export interface WorkspaceDestination {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly icon: string;
  readonly description: string;
  mount(ws: Workspace): MountedDestination;
}
