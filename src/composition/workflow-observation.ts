import { spawn } from 'node:child_process';
import { flushCompileCache } from 'node:module';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { BoardMetrics, BoardProjection } from '../application/projections/board.js';
import type { MissionCard } from '../application/projections/mission-board.js';
import type { MetricsReadAdapter } from '../application/projections/metrics-read-adapter.js';
import type { MissionId, MissionStatus } from '../domain/mission.js';
import type { ProviderExecutionSnapshot } from '../application/projections/provider-execution.js';
import { resolveKnownAgentFamilies } from '../adapters/agents/known-agent-families.js';
import type { MissionHistoryPageRequest, MissionHistorySearchQuery } from '../application/ports/mission-terminal.js';
import { cliInvocation, type CliInvocation } from '../adapters/process/cli-invocation.js';
import { withRepositoryBindings } from '../adapters/config/repository-binding.js';
import type { createProductionApplicationServices } from './application-services.js';
import type { createMissionTerminalCapability, ResolvedMissionRepository } from './mission-terminal-capability.js';

export const workflowObservationSystem = { spawn };

type BoardObservation = ({ readonly kind: 'board' } | { readonly kind: 'review-admission'; readonly mission: MissionId }
  | { readonly kind: 'board-analytics'; readonly states: readonly (readonly [MissionId, MissionStatus])[];
      readonly availability: BoardMetrics['agentAvailability'] | undefined }) & { readonly repository?: ResolvedMissionRepository };
type Observation = BoardObservation
  | { readonly kind: 'provider-execution'; readonly repository?: ResolvedMissionRepository } | { readonly kind: 'overview'; readonly mission: string } | { readonly kind: 'live'; readonly mission: string }
  | { readonly kind: 'page'; readonly mission: string; readonly request: MissionHistoryPageRequest }
  | { readonly kind: 'search'; readonly mission: string; readonly request: MissionHistorySearchQuery };
type ObservationRequest = { readonly id: number; readonly observation: Observation; readonly deadlineAt?: number };
/** Caller-counted observer load: queued and running work still owed to live callers, plus expired callers discarded so far. */
export type ObservationQueueCounters = { readonly queued: number; readonly running: number; readonly expired: number };
type ObservationResponse = { readonly id: number; readonly value?: unknown; readonly error?: string; readonly deadlineExpired?: true; readonly queue?: ObservationQueueCounters };

const OBSERVATION_TIMEOUT_MS = 10_000;
const MAX_PENDING_OBSERVATIONS = 64;
const OBSERVATION_LANES = [['current', 1], ['review-admission', 4]] as const;
type ObservationLane = typeof OBSERVATION_LANES[number][0];
const EXPIRY_SWEEP_INTERVAL_MS = 1_000;
const MAX_FAIR_LANES = 256;

/**
 * Equivalent demand shares one IPC request, except for fresh review admissions. A flight
 * outlives its callers until the child answers (or the observer fails), so repeated
 * timeouts of the same read never stack further IPC behind a child that is still busy.
 * A request lives until its last caller gives up; when the child drops it at the first
 * caller's deadline, callers still waiting get a fresh request.
 */
type Flight = { readonly key: string; readonly observation: Observation; readonly owner: ReturnType<typeof spawn>; requestId: number; readonly callers: Set<number> };
/**
 * Canonical key for equivalent demand: two typed requests carrying the same fields are
 * one request, whatever property order the caller wrote them in and however deeply the
 * payload nests. Arrays keep their order, because there it is meaning.
 */
function canonicalForm(value: unknown): string {
  if (value === null || typeof value !== 'object') { return JSON.stringify(value ?? null); }
  if (Array.isArray(value)) { return `[${value.map(canonicalForm).join(',')}]`; }
  const fields = Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => field !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${fields.map(([name, field]) => `${JSON.stringify(name)}:${canonicalForm(field)}`).join(',')}}`;
}
const flightKey = (observation: Observation, id: number) => observation.kind === 'review-admission'
  ? `review-admission:${id}` : canonicalForm(observation);

/** One read-only observer amortizes startup without blocking the HTTP event loop. */
function observer(root: string, configuration: ParallixConfiguration, cli: CliInvocation) {
  let child: ReturnType<typeof spawn> | null = null;
  let sequence = 0; let closed = false;
  let lastQueue: ObservationQueueCounters = { queued: 0, running: 0, expired: 0 };
  const pending = new Map<number, { owner: ReturnType<typeof spawn>; deadlineAt: number; flight: Flight; finish(_error?: Error, _value?: unknown): void }>();
  const flights = new Map<string, Flight>(); const outstanding = new Map<number, Flight>();
  const dropFlight = (flight: Flight) => {
    if (flights.get(flight.key) === flight) { flights.delete(flight.key); }
    for (const [id, owner] of outstanding) { if (owner === flight) { outstanding.delete(id); } }
  };
  const failFlight = (flight: Flight, error: Error) => { dropFlight(flight); for (const caller of [...flight.callers]) { pending.get(caller)?.finish(error); } };
  const sendFlight = (flight: Flight) => {
    const requestId = flight.requestId;
    const deadlineAt = Math.max(...[...flight.callers].map(caller => pending.get(caller)?.deadlineAt ?? 0));
    outstanding.set(requestId, flight);
    flight.owner.send?.({ id: requestId, observation: flight.observation, deadlineAt } satisfies ObservationRequest,
      error => { if (error && flights.get(flight.key) === flight && flight.requestId === requestId) { failFlight(flight, error); } });
  };
  const answer = (response: ObservationResponse) => {
    const flight = outstanding.get(response.id);
    outstanding.delete(response.id);
    if (!flight || flights.get(flight.key) !== flight || flight.requestId !== response.id) { return; }
    const error = response.error ? new Error(response.error) : undefined;
    if (!response.deadlineExpired) {
      dropFlight(flight);
      for (const id of [...flight.callers]) { pending.get(id)?.finish(error, response.value); }
      return;
    }
    const now = Date.now();
    for (const id of [...flight.callers]) { if ((pending.get(id)?.deadlineAt ?? 0) <= now) { pending.get(id)?.finish(error); } }
    if (flight.callers.size === 0) { dropFlight(flight); return; }
    flight.requestId = ++sequence;
    sendFlight(flight);
  };
  const start = () => {
    if (child) { return child; }
    // The host stays alive while the observer starts. Publish its compiled
    // modules now so the child can reuse them before the host eventually exits.
    flushCompileCache();
    const launched = workflowObservationSystem.spawn(cli.command, [...cli.args, '--workflow-observe', root], {
      cwd: root, env: { ...configuration.forwardedEnvironment }, stdio: ['ignore', 'ignore', configuration.storage.debugSql ? 'inherit' : 'ignore', 'ipc'], serialization: 'advanced',
    });
    child = launched;
    const fail = (error: Error) => {
      if (child === launched) { child = null; }
      for (const flight of [...flights.values()]) { if (flight.owner === launched) { dropFlight(flight); } }
      for (const call of pending.values()) { if (call.owner === launched) { call.finish(error); } }
    };
    launched.on('error', fail);
    launched.on('exit', code => fail(new Error(`Workflow observer exited (${code})`)));
    launched.on('message', value => {
      const response = value as ObservationResponse;
      if (response.queue) { lastQueue = response.queue; }
      answer(response);
    });
    return launched;
  };
  return {
    warm: () => { start(); },
    counters: (): ObservationQueueCounters => lastQueue,
    request<T>(observation: Observation): Promise<T> {
      if (closed) { return Promise.reject(new Error('Workflow observer is closed or busy')); }
      if (pending.size >= MAX_PENDING_OBSERVATIONS) { return Promise.reject(new Error('Workflow observer is closed or busy')); }
      const id = ++sequence;
      const key = flightKey(observation, id);
      const joined = flights.get(key);
      if (!joined && outstanding.size >= MAX_PENDING_OBSERVATIONS) { return Promise.reject(new Error('Workflow observer is closed or busy')); }
      const current = start();
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      const flight: Flight = joined ?? { key, observation, owner: current, requestId: id, callers: new Set<number>() };
      flight.callers.add(id); flights.set(key, flight);
      // HistoricalBoardMetrics owns the longer reconstruction lifetime and
      // aborts its dedicated process. Current reads keep their caller deadline.
      const historical = observation.kind === 'board-analytics';
      const deadlineAt = historical ? Number.POSITIVE_INFINITY : Date.now() + OBSERVATION_TIMEOUT_MS;
      const timer = historical ? null : setTimeout(() => {
        pending.get(id)?.finish(new Error('Workflow observation timed out'));
        // The deadline belongs to this caller. Keep finite cold work and its
        // warm graph alive for later requests; close owns child termination.
      }, OBSERVATION_TIMEOUT_MS);
      pending.set(id, { owner: current, deadlineAt, flight, finish(error, value) {
        if (!pending.delete(id)) { return; }
        if (timer !== null) { clearTimeout(timer); }
        flight.callers.delete(id);
        if (error) { reject(error); } else { resolve(value as T); }
      } });
      if (!joined) { sendFlight(flight); }
      return promise;
    },
    async close(terminate = false): Promise<void> {
      closed = true;
      flights.clear(); outstanding.clear();
      for (const call of pending.values()) { call.finish(new Error('Workflow observer closed')); }
      const current = child; child = null;
      if (!current) { return; }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { current.kill('SIGKILL'); resolve(); }, 2000);
        current.once('exit', () => { clearTimeout(timer); resolve(); });
        if (!terminate && current.connected) { current.disconnect(); } else { current.kill('SIGTERM'); }
      });
    },
  };
}

export async function observeWorkflow<T>(root: string, configuration: ParallixConfiguration, observation: Observation, cli = cliInvocation(process.argv[1])): Promise<T> {
  const reader = observer(root, configuration, cli);
  try { return await reader.request<T>(observation); } finally { await reader.close(); }
}

type QueuedCaller = { readonly id: number; readonly deadlineAt: number };
type QueuedObservation = { readonly key: string; readonly observation: Observation; readonly arrivedAt: number; callers: QueuedCaller[] };

const queueLane = (observation: Observation) => 'mission' in observation ? observation.mission : `\0${observation.kind}`;

/**
 * The observer's finite wait queue. Equivalent display reads coalesce; callers whose
 * deadline passed are dropped before they can run; the least recently served mission
 * lane runs next. A mission lane the observer has not served yet enters the rotation at
 * the moment its work arrived, never ahead of work that is already waiting, so sustained
 * arrivals from new missions cannot bypass a read that is queued. Current-state and
 * history reads never share a queue: the host gives history its own observer process,
 * because history reads are synchronous.
 */
function observationQueue(onExpired: (_callers: readonly QueuedCaller[]) => void) {
  const jobs: QueuedObservation[] = [];
  const servedAt = new Map<string, number>();
  // One clock for arrivals and services, so a lane's rank and a job's arrival compare.
  let tick = 0;
  const sweep = (now: number) => {
    for (const job of [...jobs]) {
      const expired = job.callers.filter(caller => caller.deadlineAt <= now);
      if (expired.length === 0) { continue; }
      job.callers = job.callers.filter(caller => caller.deadlineAt > now);
      if (job.callers.length === 0) { jobs.splice(jobs.indexOf(job), 1); }
      onExpired(expired);
    }
  };
  return {
    sweep,
    callers: () => jobs.reduce((total, job) => total + job.callers.length, 0),
    isEmpty: () => jobs.length === 0,
    clear: () => { jobs.length = 0; },
    push(observation: Observation, caller: QueuedCaller) {
      const key = flightKey(observation, caller.id);
      const duplicate = jobs.find(job => job.key === key);
      if (duplicate) { duplicate.callers.push(caller); } else { jobs.push({ key, observation, arrivedAt: ++tick, callers: [caller] }); }
    },
    next(now: number, lane: ObservationLane): QueuedObservation | undefined {
      sweep(now);
      const rank = (job: QueuedObservation) => servedAt.get(queueLane(job.observation)) ?? job.arrivedAt;
      let next: QueuedObservation | undefined;
      for (const job of jobs) {
        const jobLane = job.observation.kind === 'review-admission' ? 'review-admission' : 'current';
        if (jobLane === lane && (!next || rank(job) < rank(next))) { next = job; }
      }
      if (!next) { return undefined; }
      jobs.splice(jobs.indexOf(next), 1);
      const missionLane = queueLane(next.observation);
      servedAt.delete(missionLane);
      servedAt.set(missionLane, ++tick);
      if (servedAt.size > MAX_FAIR_LANES) { servedAt.delete(servedAt.keys().next().value!); }
      return next;
    },
  };
}

/** A rebuild abort retires the child. Observer shutdown also stops admission. */
function createHistoricalObserver(root: string, configuration: ParallixConfiguration) {
  let reader: ReturnType<typeof observer> | null = null;
  let retiring: Promise<void> | null = null;
  let closed = false;
  const retire = () => {
    if (reader) {
      retiring = reader.close(true);
      reader = null;
    }
    return retiring;
  };
  const buildMetrics: MetricsReadAdapter['buildMetrics'] = async (initialStates, availability, { signal } = {}) => {
    await retiring;
    signal?.throwIfAborted();
    if (closed) { throw new Error('Workflow observer is closed'); }
    const current = reader ??= observer(root, configuration, cliInvocation(process.argv[1]));
    const abort = () => { void retire(); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await current.request<BoardMetrics>({ kind: 'board-analytics', states: [...initialStates], availability });
    } finally {
      signal?.removeEventListener('abort', abort);
      await retiring;
    }
  };
  return {
    buildMetrics,
    close() {
      closed = true;
      return retire();
    },
  };
}

function readBoardObservation(graph: Awaited<ReturnType<typeof createProductionApplicationServices>>,
  observation: BoardObservation, rebuildHistoricalMetrics: MetricsReadAdapter['buildMetrics'],
  configuration: ParallixConfiguration) {
  if (!graph.presentationCapabilities || !graph.mission) { throw new Error('Board authority unavailable'); }
  const { boardProjection } = graph.presentationCapabilities;
  switch (observation.kind) {
    case 'board':
      // Reuse the build's topology when reading legacy agent configuration and
      // repository-scoped files. The next observation starts with a new binding.
      return withRepositoryBindings(configuration, () => boardProjection.build({ rebuildHistoricalMetrics }));
    case 'board-analytics': return boardProjection.rebuildHistoricalMetrics(new Map(observation.states), observation.availability);
    case 'review-admission': return boardProjection.buildMissionCard(observation.mission, { freshReviewEntry: true });
  }
}

export function runWorkflowObservation(root: string, configuration: ParallixConfiguration, terminalFactory: typeof createMissionTerminalCapability,
  createGraph: typeof createProductionApplicationServices): void {
  type ProductionServices = Awaited<ReturnType<typeof createProductionApplicationServices>>;
  let graph: ProductionServices | null = null;
  let terminal: ReturnType<typeof createMissionTerminalCapability> | null = null;
  let providerTerminal: ReturnType<typeof createMissionTerminalCapability> | null = null;
  let runningCallers = 0;
  const running: Record<ObservationLane, number> = { current: 0, 'review-admission': 0 };
  let graphReady: Promise<ProductionServices> | null = null;
  let expiredCallers = 0;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  let closing = false;
  let finalized = false;
  const historical = createHistoricalObserver(root, configuration);
  const send = (value: Omit<ObservationResponse, 'queue'>) => {
    if (process.connected) { process.send?.({ ...value, queue: { queued: queue.callers(), running: runningCallers, expired: expiredCallers } } satisfies ObservationResponse); }
  };
  const expire = (callers: readonly QueuedCaller[]) => {
    expiredCallers += callers.length;
    for (const caller of callers) { send({ id: caller.id, error: 'Workflow observation expired before execution', deadlineExpired: true }); }
  };
  const queue = observationQueue(expire);
  const scheduleSweep = () => {
    if (sweepTimer || queue.isEmpty() || closing) { return; }
    sweepTimer = setTimeout(() => { sweepTimer = null; queue.sweep(Date.now()); scheduleSweep(); }, EXPIRY_SWEEP_INTERVAL_MS);
    sweepTimer.unref();
  };
  const finalize = async () => {
    if (finalized || Object.values(running).some(count => count > 0) || !closing) { return; }
    finalized = true;
    graph?.presentationCapabilities?.boardProjection.cancelPendingBuilds?.();
    await historical.close();
    await graph?.operatorState.close();
    process.exit(0);
  };
  /** One graph serves the observer; a failed composition is forgotten so the next read retries it. */
  const ensureGraph = (missionRepository?: ResolvedMissionRepository) => {
    // The observer reads activity and never publishes a revision of its own.
    graphReady ??= createGraph(root, undefined, { configuration, missionRepository, activityRevision: null })
      .then(created => (graph = created), error => { graphReady = null; throw error; });
    return graphReady;
  };
  const execute = async (observation: Observation): Promise<unknown> => {
    if (observation.kind === 'provider-execution') {
      // Run metadata only: no application graph, no Git worktree resolution, no board or history projection.
      providerTerminal ??= terminalFactory(root, configuration, () => null, observation.repository);
      if (!providerTerminal.providerSnapshot) { throw new Error('Provider execution snapshot unavailable'); }
      return providerTerminal.providerSnapshot(resolveKnownAgentFamilies(root));
    }
    if (observation.kind === 'board' || observation.kind === 'board-analytics' || observation.kind === 'review-admission') {
      return readBoardObservation(await ensureGraph(observation.repository), observation, historical.buildMetrics, configuration);
    }
    terminal ??= terminalFactory(root, configuration);
    return observation.kind === 'overview' ? terminal.overview(observation.mission)
      : observation.kind === 'live' ? terminal.live(observation.mission)
      : observation.kind === 'page' ? terminal.page(observation.mission, observation.request)
      : terminal.search(observation.mission, observation.request);
  };
  const respond = async (job: QueuedObservation) => {
    const now = Date.now();
    expire(job.callers.filter(caller => caller.deadlineAt <= now));
    const live = job.callers.filter(caller => caller.deadlineAt > now);
    if (live.length === 0) { return; }
    runningCallers += live.length;
    let reply: Omit<ObservationResponse, 'id' | 'queue'>;
    try { reply = { value: await execute(job.observation) }; }
    catch (error) { reply = { error: error instanceof Error ? error.message : String(error) }; }
    runningCallers -= live.length;
    for (const caller of live) { send({ id: caller.id, ...reply }); }
  };
  const drain = () => {
    if (closing) { queue.clear(); void finalize(); return; }
    // Slow launcher probes for one Mission must leave room for other admissions and Board refreshes.
    for (const [lane, capacity] of OBSERVATION_LANES) {
      while (running[lane] < capacity) {
        const job = queue.next(Date.now(), lane);
        if (!job) { break; }
        running[lane]++;
        void respond(job).finally(() => { running[lane]--; drain(); });
      }
    }
  };
  const enqueue = (input: unknown) => {
    const request = input as ObservationRequest;
    const now = Date.now();
    const deadlineAt = Number.isFinite(request.deadlineAt) ? request.deadlineAt! : Number.POSITIVE_INFINITY;
    if (closing) { send({ id: request.id, error: 'Workflow observer is closed' }); return; }
    if (deadlineAt <= now) { expire([{ id: request.id, deadlineAt }]); return; }
    queue.sweep(now);
    if (queue.callers() + runningCallers >= MAX_PENDING_OBSERVATIONS) { send({ id: request.id, error: 'Workflow observer is busy' }); return; }
    queue.push(request.observation, { id: request.id, deadlineAt });
    drain();
    scheduleSweep();
  };
  process.on('message', enqueue);
  process.once('disconnect', () => {
    closing = true;
    void historical.close();
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
    drain();
  });
}

/** The host and its observers share the repository identity resolved at launch. */
export function workflowObservationCapabilities(root: string, configuration: ParallixConfiguration, cli?: CliInvocation, resolveRepository?: () => ResolvedMissionRepository) {
  const reader = observer(root, configuration, cli ?? cliInvocation(process.argv[1]));
  const terminalReader = observer(root, configuration, cli ?? cliInvocation(process.argv[1]));
  // History reads are synchronous, so a slow search would hold its whole process.
  // It gets its own warm observer, started on first use, and never delays current reads.
  const historyReader = observer(root, configuration, cli ?? cliInvocation(process.argv[1]));
  // A sampler's cheap read never queues behind board builds or history pages; the child starts on first use.
  const providerReader = observer(root, configuration, cli ?? cliInvocation(process.argv[1]));
  return {
    close: async () => { await Promise.all([reader.close(), terminalReader.close(), historyReader.close(), providerReader.close()]); },
    warmBoard: reader.warm,
    providerExecution: () => providerReader.request<ProviderExecutionSnapshot>({ kind: 'provider-execution', repository: resolveRepository?.() }),
    board: () => reader.request<BoardProjection>({ kind: 'board', repository: resolveRepository?.() }),
    // Admission updates launcher observations in the process that publishes the next Board.
    reviewAdmission: (mission: MissionId) => reader.request<MissionCard | null>({ kind: 'review-admission', mission, repository: resolveRepository?.() }),
    counters: () => ({ board: reader.counters(), terminal: terminalReader.counters(), history: historyReader.counters() }),
    terminal: {
      overview: (mission: string) => terminalReader.request<ReturnType<ReturnType<typeof createMissionTerminalCapability>['overview']>>({ kind: 'overview', mission }),
      live: (mission: string) => terminalReader.request<ReturnType<ReturnType<typeof createMissionTerminalCapability>['live']>>({ kind: 'live', mission }),
      page: (mission: string, request: MissionHistoryPageRequest) => historyReader.request<ReturnType<ReturnType<typeof createMissionTerminalCapability>['page']>>({ kind: 'page', mission, request }),
      search: (mission: string, request: MissionHistorySearchQuery) => historyReader.request<ReturnType<ReturnType<typeof createMissionTerminalCapability>['search']>>({ kind: 'search', mission, request }),
    },
  };
}
