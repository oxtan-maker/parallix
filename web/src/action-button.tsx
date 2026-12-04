import { useAgentMenu } from './agent-menu.js';
/**
 * A server-projected action. Only the parent can invoke it, and only when the
 * server's current projection marks it enabled.
 */
import type { CSSProperties } from 'react';
import type { WebCommandAction } from '../../src/interfaces/web/transport.js';
import { C, RADIUS, SPACE, TRACK, TYPE } from './palette.js';
import { unavailableReason, type PendingCommand } from './pending-command.js';

export const UNAVAILABLE_HINT = 'action is not available in the current server projection';

/** Keep runnable commands reachable and one explanation when none can run. */
export function cardCommands(actions: readonly WebCommandAction[]): WebCommandAction[] {
  const commands = actions.filter((action) => action.kind !== 'mission:cancel' && action.kind !== 'mission:edit');
  const enabled = commands.filter((action) => action.state === 'enabled');
  return [...(enabled.length > 0 ? enabled : commands.slice(0, 1)), ...actions.filter((action) => action.kind === 'mission:edit')];
}

function look(state: WebCommandAction['state']): CSSProperties {
  return state === 'enabled'
    ? { background: C.greenFill, border: `1px solid ${C.greenEdge}`, color: C.green }
    : { background: 'none', border: `1px solid ${C.cardEdge}`, color: C.faint };
}

function pendingLabel(action: WebCommandAction, label: string | undefined, ownPending: boolean, working: boolean) {
  return ownPending ? `${label ?? action.display} · ${working ? 'working…' : 'starting…'}` : label ?? action.display;
}

function actionAccessibility(action: WebCommandAction, ownPending: boolean, working: boolean, reason: string | null) {
  return {
    title: ownPending ? `${working ? 'Working' : 'Starting'} ${action.display}` : reason ?? action.display,
    'aria-label': `${action.display} — ${ownPending ? (working ? 'working' : 'starting') : reason === null ? 'enabled' : `unavailable: ${reason ?? UNAVAILABLE_HINT}`}`,
  };
}

export function ActionButton({ action, style, label, pending, working = false, onInvoke }: {
  action: WebCommandAction;
  style?: CSSProperties;
  /** A short face for the same action; the full display stays the accessible name. */
  label?: string;
  /** Boolean remains supported for isolated presentation callers. */
  pending?: PendingCommand | boolean;
  /** Current-work from the refreshed server projection while this request is pending. */
  working?: boolean;
  onInvoke?: (action: WebCommandAction, control: HTMLButtonElement, agent?: string) => void;
}) {
  const pendingCommand = pending === true ? { id: -1, kind: action.kind } : pending || undefined;
  const reason = unavailableReason(action, pendingCommand);
  const enabled = reason === null;
  const ownPending = pendingCommand?.kind === action.kind;
  const agentMenu = useAgentMenu(enabled && ['draft:create', 'active:execute', 'review:submit'].includes(action.kind),
    (agent, control) => onInvoke?.(action, control, agent), action.kind === 'active:execute');
  return (
    <>
    <button
      {...agentMenu.props}
      type="button"
      data-action-kind={action.kind}
      onDragStart={(event) => event.preventDefault()}
      aria-disabled={!enabled}
      onMouseDown={(event) => event.preventDefault()}
      // Keep the projected unavailable appearance, but still let the board
      // explain a rejected interaction. A disabled-looking control must not
      // turn a click from another surface into a silent no-op.
      onClick={(event) => { if (agentMenu.consumeClick()) { event.preventDefault(); event.stopPropagation(); return; } onInvoke?.(action, event.currentTarget); }}
      style={{
        ...look(action.state),
        borderRadius: RADIUS.control,
        fontFamily: 'inherit',
        fontSize: TYPE.micro,
        letterSpacing: TRACK.tight,
        padding: `${SPACE.sm}px ${SPACE.lg}px`,
        cursor: enabled ? 'pointer' : 'not-allowed',
        touchAction: 'manipulation',
        userSelect: 'none',
        whiteSpace: 'nowrap',
        ...style,
      }}
      {...actionAccessibility(action, ownPending, working, reason)}
    >
      {pendingLabel(action, label, ownPending, working)}
    </button>
    {agentMenu.view}
    </>
  );
}
