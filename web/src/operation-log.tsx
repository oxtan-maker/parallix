/**
 * The operation log strip: the server's own entries, printed in the order
 * received. Display formatting never changes producer timestamps or identities.
 *
 * Live progress is kept beside snapshots. Supported (operationId, sequence)
 * identities absorb persisted/replayed events. Unmatched live entries are
 * inserted using producer timestamps, retaining durable server order and
 * live arrival order on ties. Equal or unparseable times favor durable history
 * at the bounded tail; they do not establish authoritative cross-process order.
 * Regressed stream cursors reset transient state after host restart.
 */
import { useEffect, useRef } from 'react';
import type { WebBoardSnapshot, WebOperationLogEntry, WebProgressEvent } from '../../src/interfaces/web/transport.js';
import { C, MODAL, SPACE, TYPE } from './palette.js';

export const OPERATION_LOG_LIMIT = 256;

export interface LiveProgress {
  readonly entries: readonly WebOperationLogEntry[];
  /** The newest stream event id seen, or null before the first one. */
  readonly lastEventId: number | null;
}

export const EMPTY_LIVE_PROGRESS: LiveProgress = { entries: [], lastEventId: null };

const sameEvent = (entry: WebOperationLogEntry, operationId: string, sequence: number | undefined) =>
  sequence !== undefined && entry.sequence === sequence && entry.operationId === operationId;

/** Track the stream cursor; a regressed id means a restarted host, so drop live state. */
export function observeStreamId(live: LiveProgress, eventId: string | undefined): LiveProgress {
  const id = eventId === undefined || eventId === '' ? Number.NaN : Number(eventId);
  if (!Number.isInteger(id)) { return live; }
  if (live.lastEventId !== null && id < live.lastEventId) { return { entries: [], lastEventId: id }; }
  return { ...live, lastEventId: id };
}

export function recordProgress(live: LiveProgress, progress: WebProgressEvent): LiveProgress {
  if (live.entries.some(entry => sameEvent(entry, progress.operationId, progress.sequence))) { return live; }
  const entry = { operationId: progress.operationId, sequence: progress.sequence, phase: progress.phase, message: progress.message, timestamp: progress.timestamp, ...(progress.agent === undefined ? {} : { agent: progress.agent }) };
  return { ...live, entries: [...live.entries, entry].slice(-OPERATION_LOG_LIMIT) };
}

/** Merge by producer time without comparing different operations' sequences. */
export function withLiveProgress(snapshot: WebBoardSnapshot, live: LiveProgress): WebBoardSnapshot {
  const durable = snapshot.operationLog.filter((entry, index, entries) =>
    entry.sequence === undefined || !entries.slice(0, index).some(previous => sameEvent(previous, entry.operationId, entry.sequence)));
  const pending = live.entries.filter(entry => !durable.some(persisted => sameEvent(persisted, entry.operationId, entry.sequence)));
  const merged = [...durable];
  for (const entry of pending) {
    const time = Date.parse(entry.timestamp);
    // Earlier live entries, including equal timestamps, retain arrival order.
    // For legacy unknown timestamps keep durable history at the recent tail.
    const index = merged.findIndex(other => durable.includes(other) &&
      (!Number.isFinite(time) || !Number.isFinite(Date.parse(other.timestamp)) || Date.parse(other.timestamp) >= time));
    if (index === -1) { merged.push(entry); } else { merged.splice(index, 0, entry); }
  }
  return { ...snapshot, operationLog: merged.slice(-OPERATION_LOG_LIMIT) };
}

interface LogTimeFormats {
  readonly short: Intl.DateTimeFormat;
  readonly detail: Intl.DateTimeFormat;
  readonly zone: string;
}

/** Native disclosure keeps the complete instant available to keyboard and AT users. */
function Timestamp({ source, formats }: { source: string; formats: LogTimeFormats }) {
  // Date-only and timezone-less strings do not identify an instant honestly.
  const instant = typeof source === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(source)
    ? new Date(source) : new Date(Number.NaN);
  const year = Number(source?.slice(0, 4));
  const month = Number(source?.slice(5, 7));
  const day = Number(source?.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  // Date.parse normalizes impossible calendar dates such as February 30.
  const valid = Number.isFinite(instant.getTime()) && day >= 1 && day <= daysInMonth;
  const short = valid ? formats.short.format(instant) : 'Time unavailable';
  const detail = valid ? `${formats.detail.format(instant)} (${formats.zone}); source: ${source}`
    : source || 'No timestamp supplied';
  return <details style={{ display: 'inline-block', verticalAlign: 'top' }}>
    <summary aria-label={`${short} — full timestamp details`} style={{ cursor: 'pointer' }}>{short}</summary>
    <span>{detail}</span>
  </details>;
}

/** The one board-wide Activity area: every command result (newest first; visible cards also announce in their footer, so only hidden-card results are live regions) above the server's timestamped entries. */
export function OperationLog({ snapshot, results = [], published }: { snapshot: WebBoardSnapshot; results?: readonly (readonly [string, string, boolean])[]; published?: unknown }) {
  const area = useRef<HTMLElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const jumpToLog = () => {
    const container = area.current;
    const target = log.current;
    if (container === null || target === null) { return; }
    // Measure inside Activity; offsetTop includes page content above the scroller.
    const top = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const stickyInset = container.clientTop + SPACE.md;
    const controlsHeight = controls.current?.getBoundingClientRect().height ?? 0;
    container.scrollTop = Math.max(0, top - stickyInset - controlsHeight);
  };
  // A newly published result must be seen even after browsing older ones.
  useEffect(() => { if (published !== undefined && area.current) { area.current.scrollTop = 0; } }, [published]);
  // Use one view of the browser's current time zone for this render.
  const short = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const zone = short.resolvedOptions().timeZone;
  const formats: LogTimeFormats = { short, zone, detail: new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'full', timeStyle: 'long', hourCycle: 'h23', timeZone: zone,
  }) };
  return (
    <section
      ref={area}
      aria-label="Activity"
      data-board-activity=""
      // Focusable so keyboard users can scroll earlier results.
      tabIndex={0}
      style={{
        flexShrink: 0, borderTop: `1px solid ${C.rule}`, background: C.log,
        padding: `${SPACE.md}px ${SPACE.xxl}px`, fontSize: TYPE.meta, lineHeight: 1.7,
        height: results.length === 0 ? 64 : 160, maxHeight: '30vh', overflowY: 'auto',
      }}
    >
      {results.length > 0 && <div ref={controls} data-activity-controls="" style={{ position: 'sticky', top: 0, background: C.log, display: 'flex', gap: SPACE.md }}>
        <button type="button" data-activity-jump="latest" onClick={() => { if (area.current) { area.current.scrollTop = 0; } }}>Latest result</button>
        <button type="button" data-activity-jump="log" onClick={jumpToLog}>Server log</button>
      </div>}
      {results.map(([missionId, outcome, cardVisible], index) => (
        <p key={missionId} {...(cardVisible ? { 'data-command-result': missionId } : { 'data-command-fallback': missionId, role: 'status', 'aria-live': 'polite' })}
          data-latest={index === 0 ? '' : undefined}
          style={{ margin: 0, color: index === 0 ? C.text : MODAL.muted, fontWeight: index === 0 ? 700 : 400, overflowWrap: 'anywhere' }}>
          Result · {missionId}: {outcome}
        </p>
      ))}
      <div ref={log} data-activity-log="">
      {snapshot.operationLog.length === 0 && <div style={{ color: C.faint }}>no operations recorded</div>}
      {snapshot.operationLog.map((entry, index) => (
        <div key={`${index}:${entry.operationId}:${entry.sequence ?? ''}`} style={{ color: C.dim, whiteSpace: 'pre-wrap' }}>
          <Timestamp source={entry.timestamp} formats={formats} />{'  '}{entry.phase}{entry.message === entry.phase ? '' : `  ${entry.message}`}{'agent' in entry ? `  (${entry.agent})` : ''}
        </div>
      ))}
      </div>
    </section>
  );
}
