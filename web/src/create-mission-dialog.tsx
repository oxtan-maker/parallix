import type { MissionEditSnapshot } from '../../src/application/mission-edit-service.js';
/**
 * The "Create new mission" dialog. It collects the planning fields Parallix
 * owns (title, description and context, labels, success criteria, dependencies)
 * and sends them as one typed creation request. The host allocates the identity
 * and records the mission in backlog; nothing here starts an agent.
 *
 * The form keeps one `requestKey` for its whole life, so a retry after a
 * failure or a lost response cannot create a second mission. Failures leave
 * every entered value in place.
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import type { WebCreateMissionRequest } from '../../src/interfaces/web/transport.js';
import { sendEditMission, sendCreateMission } from './board-data.js';
import { C, MODAL, RADIUS, SPACE, TRACK, TYPE } from './palette.js';

export interface DependencyOption { readonly id: string; readonly title: string }

const FIELD: CSSProperties = {
  width: '100%', boxSizing: 'border-box', background: MODAL.field, border: `1px solid ${MODAL.edge}`, borderRadius: RADIUS.control,
  color: MODAL.text, fontFamily: 'inherit', fontSize: TYPE.body, padding: `${SPACE.sm}px ${SPACE.md}px`,
};
const LABEL: CSSProperties = { display: 'block', color: MODAL.muted, fontSize: TYPE.micro, letterSpacing: TRACK.tight, margin: `${SPACE.lg}px 0 ${SPACE.sm}px` };
const BUTTON: CSSProperties = { borderRadius: RADIUS.control, cursor: 'pointer', fontFamily: 'inherit', fontSize: TYPE.micro, letterSpacing: TRACK.tight, padding: `${SPACE.sm}px ${SPACE.lg}px` };

const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),textarea:not([disabled])';

function newRequestKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `form-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function DependencyPicker({ options, selected, editing, disabled, onChange }: {
  options: readonly DependencyOption[]; selected: readonly string[]; editing: boolean; disabled: boolean; onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((entry) => entry !== id) : [...selected, id]);
  return (
    <div>
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={panel}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => { if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false); } }}
        style={{ ...FIELD, textAlign: 'left', cursor: 'pointer' }}
      >
        {selected.length === 0 ? 'Select dependencies…' : `${selected.length} selected: ${selected.join(', ')}`}
      </button>
      {open && (
        <fieldset
          id={panel}
          aria-label={editing ? 'Mission dependencies' : 'Unfinished missions'}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); } }}
          style={{ ...FIELD, margin: `${SPACE.sm}px 0 0`, maxHeight: 150, overflowY: 'auto' }}
        >
          {options.length === 0 && <p style={{ margin: 0, color: C.dim }}>No unfinished missions to depend on.</p>}
          {options.map((option) => (
            <label key={option.id} style={{ display: 'flex', gap: SPACE.md, alignItems: 'baseline', padding: `${SPACE.xs}px 0`, cursor: 'pointer' }}>
              <input type="checkbox" disabled={disabled} checked={selected.includes(option.id)} onChange={() => toggle(option.id)} />
              <span style={{ color: C.cyan }}>{option.id}</span>
              <span style={{ color: C.muted }}>{option.title}</span>
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}

type Built = { readonly request: WebCreateMissionRequest } | { readonly problem: string; readonly focusTitle: boolean };

/**
 * Turn the form's current entries into the typed request, or the one problem to
 * show. Text fields are uncontrolled: the DOM is the single owner of what was
 * typed, so a failed request can never discard an entry.
 */
function buildRequest(form: HTMLFormElement, requestKey: string, dependencies: readonly string[]): Built {
  const read = (name: string) => ((form.elements.namedItem(name) as HTMLInputElement | null)?.value ?? '').trim();
  const [title, description, context] = [read('title'), read('description'), read('context')];
  if (title === '') { return { problem: 'Title is required. Enter a short name for the mission.', focusTitle: true }; }
  if (description === '' && context !== '') {
    return { problem: 'Add a description, or clear the context.', focusTitle: false };
  }
  return {
    request: {
      kind: 'mission:create', requestKey, title,
      ...(description === '' ? {} : { description, ...(context === '' ? {} : { context }) }),
      labels: read('labels').split(',').map((label) => label.trim()).filter(Boolean),
      successCriteria: [...form.querySelectorAll<HTMLTextAreaElement>('textarea[name="criteria"]')].map(field => field.value.trim()).filter(Boolean),
      dependencies,
    },
  };
}

function Fields({ id, pending, invalidTitle, titleField, initial }: { id: string; pending: boolean; invalidTitle: boolean; titleField: RefObject<HTMLInputElement | null>; initial?: MissionEditSnapshot }) {
  return (
    <>
      <label style={LABEL} htmlFor={`${id}-title`}>Title (required)</label>
      <input id={`${id}-title`} name="title" defaultValue={initial?.title} ref={titleField} style={FIELD} disabled={pending} aria-invalid={invalidTitle} />
      <label style={LABEL} htmlFor={`${id}-description`}>Description</label>
      <textarea id={`${id}-description`} name="description" defaultValue={initial?.description} rows={3} style={FIELD} disabled={pending} />
      <label style={LABEL} htmlFor={`${id}-context`}>Context (why it matters, optional)</label>
      <textarea id={`${id}-context`} name="context" defaultValue={initial?.context} rows={2} style={FIELD} disabled={pending} />
      <label style={LABEL} htmlFor={`${id}-labels`}>Labels (comma separated)</label>
      <input id={`${id}-labels`} name="labels" defaultValue={initial?.labels.join(', ')} style={FIELD} disabled={pending} />
      <CriteriaEditor id={id} initial={initial?.successCriteria ?? []} identities={initial?.successCriterionIds} pending={pending} />
    </>
  );
}

/** Stable row keys keep unsaved neighboring entries intact when one is removed. */
function CriteriaEditor({ id, initial, identities, pending }: { id: string; initial: readonly string[]; identities?: readonly (string | null)[]; pending: boolean }) {
  const [rows, setRows] = useState(() => (initial.length ? initial : ['']).map((value, key) => ({ key, value })));
  const nextKey = useRef(rows.length);
  const focusAfterChange = useRef<number | 'add' | null>(null);
  const controls = useRef<HTMLFieldSetElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = focusAfterChange.current;
    if (target === null) { return; }
    if (target === 'add') { addButton.current?.focus(); }
    else { controls.current?.querySelector<HTMLTextAreaElement>(`[data-criterion-key="${target}"]`)?.focus(); }
    focusAfterChange.current = null;
  }, [rows]);
  const add = () => {
    const key = nextKey.current++;
    focusAfterChange.current = key;
    setRows(current => [...current, { key, value: '' }]);
  };
  const remove = (key: number) => {
    const index = rows.findIndex(row => row.key === key);
    const remaining = rows.filter(row => row.key !== key);
    focusAfterChange.current = remaining[Math.min(index, remaining.length - 1)]?.key ?? 'add';
    setRows(remaining);
  };
  return <fieldset ref={controls} disabled={pending} style={{ border: 0, padding: 0, margin: `${SPACE.lg}px 0 0`, minWidth: 0 }}>
    <legend style={LABEL}>Success criteria</legend>
    {rows.length === 0 && <p style={{ color: C.dim, fontSize: TYPE.meta }}>No success criteria. Add one when you need it.</p>}
    {rows.map((row, index) => <div key={row.key} style={{ marginBottom: SPACE.md }}>
      <label style={LABEL} htmlFor={`${id}-criterion-${row.key}`}>Success criterion {index + 1}</label>
      <div style={{ display: 'flex', gap: SPACE.md, alignItems: 'flex-start' }}>
        <textarea id={`${id}-criterion-${row.key}`} data-criterion-key={row.key} data-criterion-id={row.key < initial.length ? identities?.[row.key] ?? undefined : undefined} name="criteria" defaultValue={row.value} rows={2} style={FIELD} disabled={pending} />
        <button type="button" disabled={pending} aria-label={`Remove criterion ${index + 1}`} onClick={() => remove(row.key)}
          style={{ ...BUTTON, background: 'none', border: `1px solid ${C.cardEdge}`, color: C.muted }}>Remove</button>
      </div>
    </div>)}
    <button ref={addButton} type="button" disabled={pending || rows.length >= 32} onClick={add}
      style={{ ...BUTTON, background: 'none', border: `1px solid ${C.cardEdge}`, color: C.cyan }}>Add criterion</button>
  </fieldset>;
}

export function CreateMissionDialog({ options, onClose, onCreated, initial }: {
  options: readonly DependencyOption[];
  initial?: MissionEditSnapshot;
  /** Dismissal without creating; focus returns to the opener. */
  onClose: () => void;
  /** The host created the mission; the parent refreshes the board. */
  onCreated: (missionId: string) => void;
}) {
  const heading = useId();
  const errorId = useId();
  const dialog = useRef<HTMLElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const requestKey = useRef(newRequestKey());
  const mounted = useRef(true);
  const [dependencies, setDependencies] = useState<string[]>([...(initial?.dependencies ?? [])]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidTitle, setInvalidTitle] = useState(false);
  useEffect(() => {
    titleField.current?.focus();
    return () => { mounted.current = false; };
  }, []);

  const fail = (message: string, focusTitle = false) => {
    setError(message);
    setInvalidTitle(focusTitle);
    if (focusTitle) { titleField.current?.focus(); }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current) { return; }
    const form = event.currentTarget as HTMLFormElement;
    const built = buildRequest(form, requestKey.current, dependencies);
    if ('problem' in built) { fail(built.problem, built.focusTitle); return; }
    submitting.current = true;
    setPending(true);
    setError(null);
    setInvalidTitle(false);
    try {
      const result = await savePlanning(built.request, initial, [...form.querySelectorAll<HTMLTextAreaElement>('textarea[name="criteria"]')].filter(field => field.value.trim()).map(field => field.dataset.criterionId ?? null));
      const created = (result.value as { missionId?: unknown } | null | undefined)?.missionId;
      if (result.status === 'completed' && typeof created === 'string') {
        if (mounted.current) { onCreated(created); }
        return;
      }
      if (mounted.current) { fail(`${result.error?.message ?? `${initial ? 'Save' : 'Creation'} ${result.status}.`} Your entries are kept — fix them or try again. If the mission changed, Cancel and reopen Edit to load the latest values.`); }
    } catch (failure) {
      if (mounted.current) { fail(`Could not reach the board host (${failure instanceof Error ? failure.message : String(failure)}). Your entries are kept — try again.`); }
    } finally {
      submitting.current = false;
      if (mounted.current) { setPending(false); }
    }
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    // The dialog is modal: the board's arrow-key card navigation must not see its keystrokes.
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); if (!submitting.current) { onClose(); } return; }
    if (event.key !== 'Tab') { return; }
    const controls = [...(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (controls.length === 0) { return; }
    const first = controls[0];
    const last = controls[controls.length - 1];
    const active = globalThis.document?.activeElement;
    if (event.shiftKey && (active === first || !dialog.current?.contains(active as Node | null))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  };

  return (
    <div
      role="presentation"
      onClick={(event) => { if (event.target === event.currentTarget && !submitting.current) { onClose(); } }}
      style={{ position: 'fixed', inset: 0, zIndex: 80, display: 'flex', alignItems: 'center', justifyContent: 'center', background: MODAL.scrim }}
    >
      <section
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={heading}
        onKeyDown={keys}
        style={{ width: 520, maxWidth: '94vw', maxHeight: '90vh', overflowY: 'auto', padding: SPACE.xxl, background: MODAL.surface, border: `1px solid ${MODAL.edge}`, borderRadius: RADIUS.panel, color: MODAL.text, fontFamily: 'inherit', boxShadow: MODAL.shadow }}
      >
        <h2 id={heading} style={{ margin: 0, fontSize: TYPE.title, letterSpacing: TRACK.normal }}>{initial ? 'Edit mission' : 'Create new mission'}</h2>
        <p style={{ margin: `${SPACE.sm}px 0 0`, color: C.dim, fontSize: TYPE.meta }}>{initial ? `Planning fields for ${initial.missionId}. Saving preserves its identity and lifecycle.` : 'The mission is added to the backlog. Nothing is drafted or started.'}</p>
        <form onSubmit={(event) => { void submit(event); }} noValidate aria-describedby={error === null ? undefined : errorId}>
          <Fields initial={initial} id={heading} pending={pending} invalidTitle={invalidTitle} titleField={titleField} />
          <span style={LABEL}>Dependencies</span>
          <DependencyPicker options={options} selected={dependencies} editing={initial !== undefined} disabled={pending} onChange={setDependencies} />
          {error !== null && <p id={errorId} role="alert" style={{ margin: `${SPACE.lg}px 0 0`, color: C.red, fontSize: TYPE.meta }}>{error}</p>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: SPACE.md, marginTop: SPACE.xxl }}>
            <button type="button" onClick={onClose} disabled={pending} style={{ ...BUTTON, background: 'none', border: `1px solid ${C.cardEdge}`, color: C.muted }}>Cancel</button>
            <button type="submit" aria-disabled={pending} style={{ ...BUTTON, background: C.greenFill, border: `1px solid ${C.greenEdge}`, color: C.green, cursor: pending ? 'progress' : 'pointer' }}>
              {pending ? (initial ? 'Saving…' : 'Creating…') : (initial ? 'Save changes' : 'Create mission')}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

async function savePlanning(request: WebCreateMissionRequest, initial?: MissionEditSnapshot, successCriterionIds?: readonly (string | null)[]) {
  return initial === undefined ? await sendCreateMission(request) : await sendEditMission({
        kind: 'mission:edit', missionId: initial.missionId, expectedVersion: initial.version,
        title: request.title, description: request.description ?? '', context: request.context ?? '',
        labels: request.labels, successCriteria: request.successCriteria, successCriterionIds, dependencies: request.dependencies,
      });
}
