/**
 * Lazy scenario-draft preview for the Delivery Board trade-off bench.
 *
 * Captures one acknowledged baseline only when the first preview is requested,
 * then reuses it for subsequent suggestions. Evaluation is tokenized so a slow
 * reply can never overwrite a newer preview; a revision change cancels the
 * captured draft. Nothing is written until the caller saves or applies.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScenarioDraftContext } from '../../../application/forecast/scenario-draft-context';
import type { ForecastScenarioPatch } from '../../../domain/forecast/scenario';
import type { ScenarioEvaluation } from '../../../domain/forecast/scenario-evaluate';

export type ScenarioPreviewStatus = 'idle' | 'capturing' | 'pending' | 'ready' | 'failed';

export type ScenarioPreview = Readonly<{
  status: ScenarioPreviewStatus;
  context: ScenarioDraftContext | null;
  evaluation: ScenarioEvaluation | null;
  patch: ForecastScenarioPatch | null;
  error: string | null;
}>;

const IDLE: ScenarioPreview = Object.freeze({
  status: 'idle',
  context: null,
  evaluation: null,
  patch: null,
  error: null,
});

export interface UseScenarioPreviewParams {
  readonly enabled: boolean;
  readonly revisionKey: number | null;
  readonly capture?: () => Promise<ScenarioDraftContext>;
  readonly evaluate?: (context: ScenarioDraftContext, patch: ForecastScenarioPatch) => Promise<ScenarioEvaluation>;
  readonly cancel?: (draftId: string) => void;
}

export function useScenarioPreview(params: UseScenarioPreviewParams): ScenarioPreview & {
  readonly preview: (patch: ForecastScenarioPatch) => Promise<void>;
  readonly reset: () => void;
} {
  const { enabled, revisionKey, capture, evaluate, cancel } = params;
  const [state, setState] = useState<ScenarioPreview>(IDLE);
  const tokenRef = useRef(0);
  const contextRef = useRef<ScenarioDraftContext | null>(null);
  const aliveRef = useRef(true);
  const cancelRef = useRef(cancel);

  useEffect(() => {
    cancelRef.current = cancel;
  }, [cancel]);

  useEffect(() => {
    contextRef.current = state.context;
  }, [state.context]);

  const reset = useCallback(() => {
    tokenRef.current += 1;
    const current = contextRef.current;
    contextRef.current = null;
    if (current) cancelRef.current?.(current.draftId);
    setState(IDLE);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      tokenRef.current += 1;
      const current = contextRef.current;
      contextRef.current = null;
      if (current) cancelRef.current?.(current.draftId);
    };
  }, []);

  useEffect(() => {
    if (!state.context) return;
    if (revisionKey !== null && state.context.baselineRevision === revisionKey) return;
    reset();
  }, [revisionKey, state.context, reset]);

  const preview = useCallback(
    async (patch: ForecastScenarioPatch) => {
      if (!enabled || !capture || !evaluate) {
        setState({
          ...IDLE,
          status: 'failed',
          error: 'Scenario preview is unavailable in this view.',
        });
        return;
      }
      const token = ++tokenRef.current;
      let context = contextRef.current;
      if (!context) {
        setState({
          status: 'capturing',
          context: null,
          evaluation: null,
          patch,
          error: null,
        });
        try {
          context = await capture();
        } catch {
          if (token === tokenRef.current) {
            setState({
              status: 'failed',
              context: null,
              evaluation: null,
              patch,
              error: 'The current plan could not be captured for preview.',
            });
          }
          return;
        }
        if (!aliveRef.current || token !== tokenRef.current) {
          cancelRef.current?.(context.draftId);
          return;
        }
        contextRef.current = context;
      }

      setState({
        status: 'pending',
        context,
        evaluation: null,
        patch,
        error: null,
      });
      try {
        const evaluation = await evaluate(context, patch);
        if (!aliveRef.current || token !== tokenRef.current) return;
        setState({
          status: 'ready',
          context,
          evaluation,
          patch,
          error: null,
        });
      } catch {
        if (!aliveRef.current || token !== tokenRef.current) return;
        setState({
          status: 'failed',
          context,
          evaluation: null,
          patch,
          error: 'The preview could not be evaluated. Try again.',
        });
      }
    },
    [enabled, capture, evaluate],
  );

  return { ...state, preview, reset };
}
