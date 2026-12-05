import { describe, expect, it } from 'vitest';
import { tallyPoints } from './workspace-overview.projection';

type F = Parameters<typeof tallyPoints>[0][number];
const f = (
  deliveryStatus: F['deliveryStatus'],
  effortPoints: number | null,
  effortPointsDone: number | null = null,
): F => ({ deliveryStatus, effortPoints, effortPointsDone });

describe('tallyPoints (overview points done / total)', () => {
  it('counts a delivered feature’s whole estimate as done', () => {
    expect(tallyPoints([f('delivered', 8)])).toEqual({ done: 8, total: 8, unestimated: 0 });
  });

  it('counts an in-progress feature’s recorded done points, clamped to its estimate', () => {
    expect(tallyPoints([f('in_progress', 13, 5), f('in_progress', 3, 9)])).toEqual({
      done: 8,
      total: 16,
      unestimated: 0,
    });
  });

  it('counts no done points for in-progress work with nothing recorded, or not-started work', () => {
    expect(tallyPoints([f('in_progress', 5), f('not_started', 8, 3)])).toEqual({
      done: 0,
      total: 13,
      unestimated: 0,
    });
  });

  it('leaves unestimated features out of both figures and counts them', () => {
    expect(tallyPoints([f('delivered', null), f('not_started', 2)])).toEqual({
      done: 0,
      total: 2,
      unestimated: 1,
    });
  });

  it('returns zeros for no features', () => {
    expect(tallyPoints([])).toEqual({ done: 0, total: 0, unestimated: 0 });
  });
});
