/**
 * Worker dispatch specs: a rejection outside the engine's own error handling
 * must still reach the client as an error reply, never as silence.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCurrentScenarioEvaluation } from '../../adapters/platform/analysis-worker.client';
import type { ScenarioEvaluationRequest } from '../../contracts/analysis-protocol';
import { AnalysisEngine } from './analysis-engine';

describe('analysis worker scenario evaluation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('replies with an error when the evaluation rejects, echoing every identity', async () => {
    const postMessage = vi.fn();
    const scope: { postMessage: typeof postMessage; onmessage?: (event: MessageEvent) => void } = { postMessage };
    vi.stubGlobal('self', scope);
    vi.spyOn(AnalysisEngine.prototype, 'evaluateScenario').mockRejectedValue(new Error('chunk failed to load'));
    await import('./analysis.worker');

    const request = {
      type: 'ScenarioEvaluationRequest',
      projectId: 'project-1',
      scenarioId: 'scenario-1',
      requestToken: 'token-1',
      scenarioFingerprint: 'fingerprint-1',
      baselineRevision: 5,
      policyVersion: 'staffed-capacity-v1',
      scenario: {},
    } as unknown as ScenarioEvaluationRequest;
    scope.onmessage?.({ data: request } as MessageEvent);

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    const reply = postMessage.mock.calls[0][0];
    expect(reply).toMatchObject({
      type: 'ScenarioEvaluationResult',
      evaluation: null,
      error: { code: 'SCENARIO_EVALUATION_FAILED', message: 'chunk failed to load' },
    });
    // The client drops replies whose identity does not match its request.
    expect(isCurrentScenarioEvaluation(request, reply)).toBe(true);
  });
});
