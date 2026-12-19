import { AgentMenuContext } from './agent-menu.js';
import { MissionEditor } from './mission-editor.js';
/**
 * The board composition: it groups the received stages into the reference's
 * three regions and renders nothing itself. Grouping is presentation only —
 * it never reorders, filters or reinterprets what the server sent, and every
 * fact on screen comes from the validated snapshot.
 *
 * Layout, spacing, palette and typography follow the design authority
 * (`Parallix Board GPU.dc.html` in the reference acceptance artifact).
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { useBoardAnalytics, workflowObservationKey } from './board-data.js';
import type { DragEvent } from 'react';
import type { WebBoardSnapshot, WebCommandAction, WebMissionCard } from '../../src/interfaces/web/transport.js';
import { VisibleCommandOutcomes } from './command-outcome.js';
import { dispatchBoardCommand } from './board-command-controller.js';
export { restoreActionFocus } from './board-command-controller.js';
import { CancelConfirmation } from './cancel-confirmation.js';
import { useRuntimeBlockClear } from './agent-runtime-block.js';
import { AttentionRail } from './attention-rail.js';
import { CreateMissionDialog } from './create-mission-dialog.js';
import { DoneRail } from './done-rail.js';
import { FlightColumn } from './flight-column.js';
import { FlowPanel } from './flow-panel.js';
import type { BoardView } from './top-bar.js';
import { IntakeColumn } from './intake-column.js';
import { OperationLog } from './operation-log.js';
import { TopBar } from './top-bar.js';
import { MissionHistory } from './mission-history.js';
import { DANGER, MODAL, RADIUS, SPACE, TRACK, TYPE } from './palette.js';
import { unavailableReason, type PendingCommands } from './pending-command.js';

// Presentation-only grouping: which reference region a received stage sits in.
// These are layout buckets, not lifecycle rules.
const INTAKE_LANES: readonly string[] = ['refined', 'backlog'];
const SHIPPED_LANE = 'done';

/**
 * In-flight lane geometry (TASK-2773.06).
 *
 * A populated lane keeps the reference minimum its card body and action row
 * need. An empty lane no longer reserves that same allocation: it claims one
 * compact column, so the width it used to hold goes to the lanes that carry
 * cards while its heading, count and drop target stay on screen. The compact
 * column does not shrink further — a narrow viewport scrolls the lane row
 * sideways instead of squeezing a heading or hiding a lane.
 *
 * Emptiness is the server's card count and nothing else, so this is a layout
 * fact only: it never adds, removes or re-ranks a command, and the drop
 * contract stays the server-projected target lanes on the wire.
 */
export const FLIGHT_LANE_MIN_WIDTH_PX = 318;
export const EMPTY_FLIGHT_LANE_WIDTH_PX = 180;

/** The lane wrapper's allocation: compact when the server sent no cards. */
export function flightLaneStyle(cardCount: number): CSSProperties {
  return cardCount === 0
    ? { flex: `0 0 ${EMPTY_FLIGHT_LANE_WIDTH_PX}px`, minWidth: EMPTY_FLIGHT_LANE_WIDTH_PX, minHeight: 0 }
    : { flex: 1, minWidth: FLIGHT_LANE_MIN_WIDTH_PX, minHeight: 0 };
}

/** A drop is valid only for one enabled, server-projected target intent. */
export function dragActionForTarget(actions: readonly WebCommandAction[], lane: WebMissionCard['lane']): WebCommandAction | null {
  const matches = actions.filter((action) => action.state === 'enabled' && action.targetLane === lane);
  return matches.length === 1 ? matches[0] : null;
}


function setDragPreview(event: DragEvent<HTMLElement>, card: WebMissionCard) {
  const preview = document.createElement('div');
  preview.textContent = card.id;
  Object.assign(preview.style, {
    position: 'fixed', top: '-1000px', left: '-1000px', padding: `${SPACE.sm}px ${SPACE.md}px`, borderRadius: RADIUS.control,
    border: `1px solid ${MODAL.accent}`, background: MODAL.accentFill, color: MODAL.accent, font: `${TYPE.body}px monospace`,
  });
  document.body.append(preview);
  event.dataTransfer.setData('text/plain', card.id);
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setDragImage(preview, 12, 12);
  requestAnimationFrame(() => preview.remove());
}


function useBoardModel(snapshot: WebBoardSnapshot, onRefresh: () => Promise<void>) {
  const [editRequest, setEditRequest] = useState<{ id: string; control: HTMLButtonElement } | null>(null);
  const [view, setView] = useState<BoardView>('board');
  const [pendingCommands, setPendingCommands] = useState<PendingCommands>(new Map());
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, string>>(new Map());
  const [resultRevision, setResultRevision] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dragged, setDragged] = useState<WebMissionCard | null>(null);
  const [terminalMission, setTerminalMission] = useState<string | null>(null);
  const terminalOpener = useRef<HTMLElement | null>(null);
  const closeTerminal = useCallback(() => {
    setTerminalMission(null);
    queueMicrotask(() => { if (terminalOpener.current?.isConnected) { terminalOpener.current.focus(); } });
  }, []);
  /** The opener of the creation dialog, so dismissing it returns focus there. */
  const [createFrom, setCreateFrom] = useState<HTMLButtonElement | null>(null);
  const closeCreate = () => {
    const opener = createFrom;
    setCreateFrom(null);
    queueMicrotask(() => { if (opener?.isConnected) { opener.focus(); } });
  };
  /**
   * The pending destructive confirmation. Every other action dispatches on the
   * click that invoked it; cancellation deletes rows, so it takes a second,
   * separately labelled click that only this panel offers.
   */
  const [cancelPrompt, setCancelPrompt] = useState<{ card: WebMissionCard; action: WebCommandAction; control: HTMLButtonElement } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const pressedAction = useRef<{ missionId: string; kind: string } | null>(null);
  const pendingRef = useRef<Map<string, { id: number; kind: WebCommandAction['kind'] }>>(new Map());
  const requestSequence = useRef(0);
  const latestInteraction = useRef(0);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const publishPending = () => { if (mounted.current) { setPendingCommands(new Map(pendingRef.current)); } };
  const publishOutcome = (missionId: string, text: string) => {
    if (mounted.current) {
      setOutcomes((current) => { const next = new Map(current); next.delete(missionId); return next.set(missionId, text); });
      setResultRevision((current) => current + 1);
    }
  };
  const clearOutcome = (missionId: string) => {
    if (mounted.current) { setOutcomes((current) => { if (!current.has(missionId)) { return current; } const next = new Map(current); next.delete(missionId); return next; }); }
  };
  const moveSelection = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-board-card]') && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      setSelectedId(target.dataset.boardCard ?? null);
      terminalOpener.current = target;
      setTerminalMission(target.dataset.boardCard ?? null);
      return;
    }
    if (target.closest('button,a,summary,details,input,textarea,select,[role="button"],[data-board-activity]')) { return; }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') { return; }
    const cards = [...(root.current?.querySelectorAll<HTMLElement>('[data-board-card]') ?? [])];
    if (cards.length === 0) { return; }
    const current = (event.target as HTMLElement).closest<HTMLElement>('[data-board-card]');
    const index = Math.max(0, current === null ? -1 : cards.indexOf(current));
    const next = cards[(index + (event.key === 'ArrowDown' ? 1 : -1) + cards.length) % cards.length];
    event.preventDefault();
    next.focus();
    setSelectedId(next.dataset.boardCard ?? null);
  };
  const startDrag = (card: WebMissionCard, event: DragEvent<HTMLElement>) => {
    if (pressedAction.current !== null || (event.target as HTMLElement).closest('button') !== null) { event.preventDefault(); return; }
    if (pendingRef.current.has(card.id)) { event.preventDefault(); publishOutcome(card.id, 'Drag unavailable while a command is running for this mission.'); return; }
    setDragPreview(event, card);
    setDragged(card);
  };
  const dispatch = (card: WebMissionCard, action: WebCommandAction, control?: HTMLButtonElement, agent?: string) => dispatchBoardCommand(card, action, control, { pendingRef, requestSequence, latestInteraction, mounted, root, setEditRequest, publishPending, publishOutcome, onRefresh }, agent);
  const open = (card: WebMissionCard, action: WebCommandAction, control: HTMLButtonElement, agent?: string) => {
    const unavailable = unavailableReason(action, pendingRef.current.get(card.id));
    if (unavailable !== null) { publishOutcome(card.id, unavailable); return; }
    clearOutcome(card.id);
    if (action.kind === 'mission:cancel') { setCancelPrompt({ card, action, control }); return; }
    void dispatch(card, action, control, agent);
  };
  const dropAction = (lane: WebMissionCard['lane']) => {
    if (dragged === null) { return; }
    if (pendingRef.current.has(dragged.id)) { publishOutcome(dragged.id, 'Drop unavailable while a command is running for this mission.'); return; }
    const current = snapshot.stages.flatMap((stage) => stage.cards).find((card) => card.id === dragged.id);
    const matches = (current?.actions ?? []).filter((action) => action.state === 'enabled' && action.targetLane === lane);
    setDragged(null);
    const action = dragActionForTarget(current?.actions ?? [], lane);
    if (action === null) {
      publishOutcome(dragged.id, `Drop unavailable: ${matches.length === 0 ? 'no enabled projected action targets this lane' : 'more than one projected action targets this lane'}.`);
      return;
    }
    setSelectedId(dragged.id);
    if (current !== undefined) { void dispatch(current, action); }
  };
  const canDrop = (lane: WebMissionCard['lane']) => dragged !== null && !pendingRef.current.has(dragged.id) && dragActionForTarget(dragged.actions, lane) !== null;
  const selectTerminal = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button,a,summary,details,[role="button"]') !== null) { return; }
    const card = (event.target as HTMLElement).closest<HTMLElement>('[data-board-card]');
    if (card !== null) { terminalOpener.current = card; setSelectedId(card.dataset.boardCard ?? null); setTerminalMission(card.dataset.boardCard ?? null); }
  };
  return { root, moveSelection, selectTerminal, pressedAction, publishOutcome, view, setView, setCreateFrom, selectedId, pendingCommands, setSelectedId, open, startDrag, dropAction, canDrop, cancelPrompt, setCancelPrompt, outcomes, resultRevision, pendingRef, dispatch, editRequest, setEditRequest, createFrom, closeCreate, terminalMission, closeTerminal };
}

function BoardCancellation({ cancelPrompt, setCancelPrompt, snapshot, outcomes, pendingRef, publishOutcome, dispatch }: Pick<ReturnType<typeof useBoardModel>, 'cancelPrompt' | 'setCancelPrompt' | 'outcomes' | 'pendingRef' | 'publishOutcome' | 'dispatch'> & { snapshot: WebBoardSnapshot }) {
  return (
cancelPrompt !== null && (
        <CancelConfirmation missionId={cancelPrompt.card.id} opener={cancelPrompt.control}
          feedback={outcomes.get(cancelPrompt.card.id)}
          onKeep={() => { setCancelPrompt(null); publishOutcome(cancelPrompt.card.id, `Kept ${cancelPrompt.card.id}. Nothing was deleted.`); }}>

          <p style={{ margin: 0, fontSize: TYPE.body }}>
            {`Cancelling ${cancelPrompt.card.id} deletes its lifecycle rows — lanes, checkpoints, review rounds, findings and session markers — and cannot be undone. Usage statistics are kept, and its git branch and worktree stay for you to remove.`}
          </p>
          <div style={{ display: 'flex', gap: SPACE.md, marginTop: SPACE.md }}>
            <button
              type="button"
              onClick={() => {
                const pending = cancelPrompt;
                const card = snapshot.stages.flatMap((stage) => stage.cards).find((candidate) => candidate.id === pending.card.id);
                const action = card?.actions.find((candidate) => candidate.kind === pending.action?.kind);
                const unavailable = card === undefined ? 'mission is no longer in the current projection' : action === undefined
                  ? 'cancellation is no longer available in the current server projection'
                  : unavailableReason(action, pendingRef.current.get(card.id));
                if (card === undefined || action === undefined || unavailable !== null) { publishOutcome(pending.card.id, `Cancellation was not sent: ${unavailable}`); return; }
                setCancelPrompt(null);
                void dispatch(card, action);
              }}
              style={{ background: DANGER.fill, border: `1px solid ${DANGER.controlEdge}`, borderRadius: RADIUS.control, color: DANGER.controlText, cursor: 'pointer', fontFamily: 'inherit', fontSize: TYPE.micro, letterSpacing: TRACK.tight, padding: `${SPACE.sm}px ${SPACE.lg}px` }}
            >
              {`delete ${cancelPrompt.card.id} lifecycle rows`}
            </button>
            <button
              type="button"
              data-cancel-keep
              onClick={() => { setCancelPrompt(null); publishOutcome(cancelPrompt.card.id, `Kept ${cancelPrompt.card.id}. Nothing was deleted.`); }}
              style={{ background: 'none', border: `1px solid ${MODAL.controlEdge}`, borderRadius: RADIUS.control, color: MODAL.muted, cursor: 'pointer', fontFamily: 'inherit', fontSize: TYPE.micro, letterSpacing: TRACK.tight, padding: `${SPACE.sm}px ${SPACE.lg}px` }}
            >
              keep mission
            </button>
          </div>
        </CancelConfirmation>
      )
  );
}

export function Board({ snapshot, onRefresh }: { snapshot: WebBoardSnapshot; onRefresh: () => Promise<void> }) {
  const { root, moveSelection, selectTerminal, pressedAction, publishOutcome, view, setView, setCreateFrom, selectedId, pendingCommands, setSelectedId, open, startDrag, dropAction, canDrop, cancelPrompt, setCancelPrompt, outcomes, resultRevision, pendingRef, dispatch, editRequest, setEditRequest, createFrom, closeCreate, terminalMission, closeTerminal } = useBoardModel(snapshot, onRefresh);
  const { clearingBlock, clearError, confirmClear } = useRuntimeBlockClear(onRefresh);
  // The historical analytics family is read on its own path, off the workflow
  // observation, and renders with its own freshness (TASK-2854.04).
  const analytics = useBoardAnalytics(workflowObservationKey(snapshot.freshness));
  const [doneDisclosure, setDoneDisclosure] = useState({ rail: false, history: false });
  const onDoneDisclosure = (level: 'rail' | 'history', open: boolean) => {
    setDoneDisclosure(current => current[level] === open ? current : { ...current, [level]: open });
  };
  const visibleIds = new Set(snapshot.stages.flatMap(stage => stage.lane !== SHIPPED_LANE ? stage.cards
    : doneDisclosure.rail ? [...stage.cards, ...(doneDisclosure.history ? stage.historyCards ?? [] : [])] : []).map(card => card.id));
  const visibleOutcomes = new Map([...outcomes].filter(([id]) => visibleIds.has(id)));
  // The intake bucket stacks in the reference's order; every other lane keeps
  // the order the server sent.
  const intake = snapshot.stages
    .filter((stage) => INTAKE_LANES.includes(stage.lane))
    .sort((a, b) => INTAKE_LANES.indexOf(a.lane) - INTAKE_LANES.indexOf(b.lane));
  const flight = snapshot.stages.filter((stage) => !INTAKE_LANES.includes(stage.lane) && stage.lane !== SHIPPED_LANE);
  const shipped = snapshot.stages.filter((stage) => stage.lane === SHIPPED_LANE);

  return (
    <VisibleCommandOutcomes.Provider value={visibleOutcomes}>
    <AgentMenuContext.Provider value={{
      families: snapshot.agentAvailability,
      clearingBlock,
      onClearBlock: snapshot.freshness.state === 'fresh' ? confirmClear : undefined,
    }}>
    <div ref={root} tabIndex={-1} onKeyDown={moveSelection} onClick={selectTerminal}
      style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}
      onPointerDownCapture={(event) => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action-kind]');
        const card = button?.closest<HTMLElement>('[data-board-card]');
        pressedAction.current = button && card ? { missionId: card.dataset.boardCard!, kind: button.dataset.actionKind! } : null;
      }}
      onClickCapture={(event) => {
        const pressed = pressedAction.current;
        pressedAction.current = null;
        if (pressed === null || event.detail === 0) { return; }
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action-kind]');
        if (button?.dataset.actionKind === pressed.kind && button.closest<HTMLElement>('[data-board-card]')?.dataset.boardCard === pressed.missionId) { return; }
        event.preventDefault(); event.stopPropagation();
        publishOutcome(pressed.missionId, 'Action was not sent: the control changed during the press. Select the refreshed action to try again.');
      }}>
      {clearError && <p role="alert" style={{ margin: SPACE.md, color: MODAL.muted }}>{clearError}</p>}
      {view === 'flow' ? <FlowPanel snapshot={snapshot} analytics={analytics.state} onReobserve={analytics.reobserve} onNavigate={setView} /> : <>
      <TopBar snapshot={snapshot} analytics={analytics.state} onNavigate={setView} onCreate={setCreateFrom}
        onClearCodex={confirmClear} clearingCodex={clearingBlock} />
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <AttentionRail reasonCards={[...intake.flatMap(stage => stage.cards), ...flight.flatMap(stage => stage.cards)]} snapshot={snapshot} selectedId={selectedId} pendingCommands={pendingCommands} onSelect={setSelectedId} onAction={(item, control, agent) => {
          const card = snapshot.stages.flatMap((stage) => stage.cards).find((candidate) => candidate.id === item.missionId);
          if (card !== undefined && item.action && item.action.kind !== 'manual') { open(card, item.action, control, agent); } else { publishOutcome(item.missionId, `Mission ${item.missionId} is no longer in the current projection.`); }
        }} />
        <div style={{ flex: 1, display: 'flex', minWidth: 0, minHeight: 0, gap: SPACE.xl, padding: SPACE.xl, overflowX: 'auto' }}>
          {intake.length > 0 && (
            <div style={{ width: 222, flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: 0, gap: SPACE.xxl }}>
              {intake.map((stage, index) => (
                <IntakeColumn
                  key={stage.lane}
                  stage={stage}
                  snapshotRevision={snapshot.freshness.revision}
                  onAction={open}
                  onSelect={setSelectedId}
                  onDragStart={startDrag}
                  onDrop={dropAction}
                  selectedId={selectedId}
                  pendingCommands={pendingCommands}
                  draggable={canDrop(stage.lane) === true}
                  style={index === 0
                    ? { minHeight: 80, maxHeight: '44%', flexShrink: 0 }
                    : { flex: 1, minHeight: 0 }}
                />
              ))}
            </div>
          )}
          {flight.map((stage) => (
            <div key={stage.lane} aria-dropeffect={canDrop(stage.lane) ? 'move' : undefined} style={flightLaneStyle(stage.cards.length)}>
              <FlightColumn stage={stage} snapshotRevision={snapshot.freshness.revision} onAction={open} onSelect={setSelectedId} onDragStart={startDrag} onDrop={dropAction} selectedId={selectedId} pendingCommands={pendingCommands} draggable={canDrop(stage.lane) === true} style={{ height: '100%' }} />
            </div>
          ))}
          {shipped.map((stage) => <DoneRail key={stage.lane} stage={stage} snapshotRevision={snapshot.freshness.revision} disclosure={doneDisclosure} onDisclosureChange={onDoneDisclosure} />)}
        </div>
      </div>
      <BoardCancellation cancelPrompt={cancelPrompt} setCancelPrompt={setCancelPrompt} snapshot={snapshot} outcomes={outcomes} pendingRef={pendingRef} publishOutcome={publishOutcome} dispatch={dispatch} />
      <MissionEditor snapshot={snapshot} onRefresh={onRefresh} request={editRequest} onClose={() => setEditRequest(null)} />
      {createFrom !== null && (
        <CreateMissionDialog
          // Unfinished missions only, exactly the cards the board shows outside done.
          options={snapshot.stages.filter((stage) => stage.lane !== SHIPPED_LANE).flatMap((stage) => stage.cards).filter((card) => !card.closed).map((card) => ({ id: card.id, title: card.title }))}
          onClose={closeCreate}
          onCreated={(missionId) => {
            closeCreate();
            publishOutcome(missionId, `Created ${missionId} in backlog.`);
            void onRefresh().catch(() => publishOutcome(missionId, `Created ${missionId} in backlog. The board could not refresh yet; it will update on the next change.`));
          }}
        />
      )}
      {terminalMission !== null && <MissionHistory missionId={terminalMission} onClose={closeTerminal} />}
      <OperationLog snapshot={snapshot} published={resultRevision} results={[...outcomes.entries()].reverse().map(([missionId, text]) => [missionId, text, visibleIds.has(missionId)] as const)} />
      </>}
    </div>
    </AgentMenuContext.Provider>
    </VisibleCommandOutcomes.Provider>
  );
}
