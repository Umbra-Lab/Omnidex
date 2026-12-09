// Types for import-pack.mjs, so the vitest suite in electron/ can import it under strict tsc.
export interface PlannedCopy {
  from: string;
  to: string;
  size: number;
  mtimeMs: number;
}

export interface Receipt {
  tool: string;
  state: 'started' | 'complete' | 'rolled-back' | 'undone';
  started: string;
  files: PlannedCopy[];
  folders: string[];
  [key: string]: unknown;
}

export interface Totals {
  files: number;
  bytes: number;
  skipped: number;
  fingerprint: string;
}

export function planDigest(
  plan: Record<string, unknown>,
  scope: string,
  totals: Totals | null,
): string;
export function editorBlocking(lines: string[], projectFile: string): string | null;
export function copyAll(
  copies: PlannedCopy[],
  receiptPath: string,
  receipt: Receipt,
  limitBytes: number,
): Promise<void>;
export function undo(
  receiptPath: string,
  check?: (projectFile: string) => void,
): { removed: number; kept: string[]; state: string };
