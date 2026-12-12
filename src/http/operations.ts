import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Firestore } from 'firebase-admin/firestore';
import { HttpError } from '../shared/id.js';
import type { Project, ImportProgress } from '../projects/service.js';
import type { GenerationBatch } from '../generation/service.js';
import { baseSecurityHeaders } from './cors.js';

export type Operation = { projectId: string; kind: 'import' | 'generation'; id: string };
export type OperationOutcome = 'succeeded' | 'partial' | 'failed' | 'superseded';
type NoticeFields = {
  transcriptionStage?: GenerationBatch['transcriptionStage'];
  transcriptReady?: boolean;
  preparation?: Project['preparation'];
  importAttempt?: number;
  importUpdatedAt?: number;
  importProgress?: ImportProgress;
  status: Project['status'] | GenerationBatch['status'] | 'superseded';
  ready?: number;
  failed?: number;
};
export type Notice = NoticeFields & ({ terminal: false } | { terminal: true; outcome: OperationOutcome });
export type OperationObserver = {
  check: (uid: string, operation: Operation) => Promise<void>;
  subscribe: (uid: string, operation: Operation, changed: (notice: Notice) => void, failed: (error: unknown) => void) => () => void;
};

const importOutcomes: Record<Project['status'], OperationOutcome | null> = {
  queued: null,
  importing: null,
  source_ready: 'succeeded',
  source_expired: 'failed',
  failed: 'failed',
  deleted: 'failed',
};

const generationOutcomes: Record<GenerationBatch['status'], OperationOutcome | null> = {
  queued: null,
  transcribing: null,
  generating: null,
  completed: 'succeeded',
  partial: 'partial',
  failed: 'failed',
};

function notice(operation: Operation, value: Project | GenerationBatch | undefined): Notice {
  if (!value || value.status === 'deleted' || (operation.kind === 'import' ? (value as Project).importOperationId : (value as GenerationBatch).id ?? 'batch') !== operation.id) return { status: 'superseded', terminal: true, outcome: 'superseded' };
  if (operation.kind === 'import') {
    const project = value as Project;
    const outcome = importOutcomes[project.status];
    const base: NoticeFields = {
      status: project.status,
      ...(project.preparation === 'transcribing' && project.transcriptionStage ? { transcriptionStage: project.transcriptionStage } : {}),
      ...(project.preparation ? { preparation: project.preparation } : {}),
      importAttempt: project.attempts,
      importUpdatedAt: project.updatedAt,
      ...(project.status === 'importing' && project.importProgress ? { importProgress: project.importProgress } : {}),
    };
    return outcome ? { ...base, terminal: true, outcome } : { ...base, terminal: false };
  }
  const batch = value as GenerationBatch;
  const outcome = generationOutcomes[batch.status];
  const base: NoticeFields = {
    status: batch.status,
    ...(typeof batch.transcriptReady === 'boolean' ? { transcriptReady: batch.transcriptReady } : {}),
    ...(batch.status === 'transcribing' && batch.transcriptionStage ? { transcriptionStage: batch.transcriptionStage } : {}),
    ...(batch.slots ? { ready: batch.slots.filter(slot => slot.status === 'ready').length, failed: batch.slots.filter(slot => slot.status === 'failed').length } : {}),
  };
  return outcome ? { ...base, terminal: true, outcome } : { ...base, terminal: false };
}

export function firestoreOperations(db: Firestore): OperationObserver {
  const project = (uid: string, id: string) => db.collection('accounts').doc(uid).collection('projects').doc(id);
  return {
    async check(uid, operation) {
      const ref = project(uid, operation.projectId);
      const saved = (await ref.get()).data() as Project | undefined;
      if (!saved || saved.status === 'deleted') throw new HttpError(404, 'project_not_found', 'Project not found.');
      if (operation.kind === 'import') {
        if (saved.importOperationId === operation.id) return;
        const account = db.collection('accounts').doc(uid);
        const keys = await Promise.all(['intakeKeys', 'importRetryKeys', 'sourceRestoreKeys'].map(name => account.collection(name).where('importOperationId', '==', operation.id).limit(1).get()));
        if (keys.some(result => result.docs.some(doc => doc.data().projectId === operation.projectId))) return;
      } else {
        const batch = (await ref.collection('generation').doc('batch').get()).data();
        if (batch && (batch.id ?? 'batch') === operation.id) return;
        if ((await ref.collection('generation').doc(`history-${operation.id}`).get()).exists) return;
      }
      throw new HttpError(404, 'operation_not_found', 'Operation not found.');
    },
    subscribe(uid, operation, changed, failed) {
      const ref = project(uid, operation.projectId);
      const target = operation.kind === 'import' ? ref : ref.collection('generation').doc('batch');
      return target.onSnapshot(snapshot => changed(notice(operation, snapshot.data() as Project | GenerationBatch | undefined)), failed);
    },
  };
}

type SseEvent = 'accepted' | 'changed' | 'terminal' | 'stream_error';
const streamHeaders = { ...baseSecurityHeaders, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' };
const sseFrame = (operation: Operation, event: SseEvent, data: object) => `event: ${event}\ndata: ${JSON.stringify({ version: 1, operation, ...data })}\n\n`;

/** An accepted replay stays recoverable even when no observer slot is available. */
export function acknowledgeOperation(response: ServerResponse, operation: Operation, code: string) {
  response.writeHead(200, streamHeaders);
  response.end(sseFrame(operation, 'accepted', { refresh: true }) + sseFrame(operation, 'stream_error', { code }));
}

/** One bounded write queue: a blocked client is closed instead of accumulating notifications. */
export function streamOperation(request: IncomingMessage, response: ServerResponse, options: {
  observer: OperationObserver; uid: string; operation: Operation; accepted: boolean;
  verify: () => Promise<unknown>; expiresAt?: number; maxMilliseconds: number; heartbeatMilliseconds?: number;
  now?: () => number; shutdown?: AbortSignal; onError?: (error: unknown) => void;
}) {
  if (request.aborted || response.destroyed || options.shutdown?.aborted) {
    if (options.shutdown?.aborted && options.accepted && !request.aborted && !response.destroyed) {
      acknowledgeOperation(response, options.operation, 'server_shutdown');
    } else {
      response.end();
    }
    return Promise.resolve();
  }
  return new Promise<void>(resolve => {
    let unsubscribe: (() => void) | undefined;
    let closed = false;
    let previous = '';
    let heartbeat: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let verifying = false;
    let attached = false;
    let pending: Notice | undefined;
    const close = (destroy = false) => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat); clearTimeout(deadline); unsubscribe?.();
      response.off('close', onClose); options.shutdown?.removeEventListener('abort', shutdown);
      if (destroy) response.destroy(); else response.end();
      resolve();
    };
    const onClose = () => close();
    const write = (event: SseEvent, data: object) => {
      if (closed) return;
      if (!response.write(sseFrame(options.operation, event, data))) close(true);
    };
    const failure = (code: string) => { write('stream_error', { code }); close(); };
    const shutdown = () => failure('server_shutdown');
    const changed = (state: Notice) => {
      if (!attached) { pending = state; return; }
      const serialized = JSON.stringify(state);
      if (serialized === previous || closed) return;
      previous = serialized;
      write(state.terminal ? 'terminal' : 'changed', state);
      if (state.terminal) close();
    };
    response.on('close', onClose);
    options.shutdown?.addEventListener('abort', shutdown, { once: true });
    response.writeHead(200, streamHeaders);
    response.flushHeaders();
    // Subscribe first; Firestore immediately delivers committed current state, including already-terminal work.
    try {
      unsubscribe = options.observer.subscribe(options.uid, options.operation, changed, error => { options.onError?.(error); failure('observation_unavailable'); });
      if (closed) { unsubscribe(); return; }
      write(options.accepted ? 'accepted' : 'changed', { refresh: true });
      attached = true;
      if (pending) changed(pending);
      if (closed) return;
      const now = options.now ?? Date.now;
      const lifetime = Math.min(options.maxMilliseconds, options.expiresAt === undefined ? options.maxMilliseconds : options.expiresAt - now());
      deadline = setTimeout(() => failure('stream_expired'), Math.max(1, lifetime));
      heartbeat = setInterval(() => {
        if (!verifying && !closed) {
          verifying = true;
          void options.verify().catch(error => {
            if (closed) return;
            if (error instanceof HttpError && error.status === 401) failure('authentication_required');
            else { options.onError?.(error); failure('observation_unavailable'); }
          }).finally(() => { verifying = false; });
        }
        if (!closed && !response.write(': heartbeat\n\n')) close(true);
      }, options.heartbeatMilliseconds ?? 15_000);
      if (options.shutdown?.aborted || request.aborted || response.destroyed) close();
    } catch (error) { options.onError?.(error); failure('observation_unavailable'); }
  });
}
