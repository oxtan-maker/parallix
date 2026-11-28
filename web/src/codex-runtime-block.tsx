import { useState } from 'react';
import { clearCodexRuntimeBlock } from './board-data.js';

export function useCodexClear(onRefresh: () => Promise<void>) {
  const [clearingCodex, setClearingCodex] = useState(false);
  const [codexClearError, setCodexClearError] = useState<string | null>(null);
  async function confirmCodexClear() {
    if (clearingCodex || !window.confirm('Clear the local Codex runtime block stored by Parallix? Reset your Codex quota with the provider separately before clearing the local block.')) { return; }
    setClearingCodex(true);
    setCodexClearError(null);
    try {
      const result = await clearCodexRuntimeBlock();
      if (result.status === 'completed') {
        await onRefresh().catch(() => setCodexClearError('The Board could not refresh after clearing the Codex runtime block.'));
      } else {
        setCodexClearError(result.error?.message ?? 'Could not clear the Codex runtime block.');
      }
    } catch {
      setCodexClearError('Could not confirm that the Codex runtime block cleared.');
    } finally {
      setClearingCodex(false);
    }
  }
  return { clearingCodex, codexClearError, confirmCodexClear };
}
