import { useState } from 'react';
import type { WebAgentBlockTarget } from '../../src/interfaces/web/transport.js';
import { clearRuntimeBlock } from './board-data.js';
import { agentBlockLabel } from './format.js';

export function useRuntimeBlockClear(onRefresh: () => Promise<void>) {
  const [clearingBlock, setClearingBlock] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  async function confirmClear(target?: WebAgentBlockTarget) {
    const label = target ? agentBlockLabel(target) : 'Codex';
    const message = target
      ? `Clear the local runtime block for ${label}?`
      : 'Clear the local Codex runtime block stored by Parallix? Reset your Codex quota with the provider separately before clearing the local block.';
    if (clearingBlock || !window.confirm(message)) { return; }
    setClearingBlock(true);
    setClearError(null);
    try {
      const result = await clearRuntimeBlock(target);
      if (result.status === 'completed') {
        await onRefresh().catch(() => setClearError(`The Board could not refresh after clearing the runtime block for ${label}.`));
      } else {
        setClearError(result.error?.message ?? `Could not clear the runtime block for ${label}.`);
      }
    } catch {
      setClearError(`Could not confirm that the runtime block for ${label} cleared.`);
    } finally {
      setClearingBlock(false);
    }
  }
  return { clearingBlock, clearError, confirmClear };
}
