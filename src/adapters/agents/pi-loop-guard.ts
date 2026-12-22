import type { ExtensionFactory, LoadExtensionsResult } from '@earendil-works/pi-coding-agent';
import loopGuard from 'pi-death-loop-guard/extension';
import { failureReason, StructuredFailure } from '../../domain/failure-reason.js';
import type { AgentStreamRenderer } from './agent-stream-view.js';

export type PiLoopGuard = ReturnType<typeof createPiLoopGuard>;

export function createPiLoopGuard(renderer: AgentStreamRenderer) {
  let failure: StructuredFailure | undefined;
  const factory: ExtensionFactory = pi => loopGuard(pi, ({ type, sessionId }) => {
    if (type === 'abort') {
      failure = new StructuredFailure('Pi session stopped after three repeated tool-call blocks',
        failureReason('tool-loop-abort', 'process', { sessionId }));
    }
    renderer.render([{ kind: 'diagnostic', isError: type === 'abort',
      text: JSON.stringify({ type: `pi.loop-guard.${type}`, sessionId }) }]);
  });
  const extension = { name: 'parallix-loop-guard', factory, hidden: true };
  const path = `<inline:${extension.name}>`;
  return {
    extension,
    path,
    assertLoaded(loaded: Pick<LoadExtensionsResult, 'extensions' | 'errors'>) {
      const error = loaded.errors.find(entry => entry.path === path);
      if (error) { throw new Error(`Pi loop guard failed to load: ${error.error}`); }
      if (!loaded.extensions.some(entry => entry.path === path)) {
        throw new Error('Pi loop guard is missing from the loaded extensions');
      }
    },
    get failure() { return failure; },
  };
}
