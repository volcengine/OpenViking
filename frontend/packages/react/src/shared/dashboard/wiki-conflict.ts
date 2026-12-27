export interface WikiConflict {
  id: string;
  matchText: string;
  description: string;
  reason: string;
  severity: 'high' | 'medium' | 'low';
  state: 'unfixed' | 'fixed';
  beginTime: number;
  fixTime: number | null;
  fixPlan: string;
  resolutionBasis: string;
  resolutionSource?: 'manual' | 'automatic';
  conflictType?: 'fact' | 'opinion' | 'human_conclusion';
  resolvedBy?: string;
  location:
    | { status: 'unique'; start: number; end: number; line: number }
    | { status: 'missing' | 'ambiguous' };
}
