export type UploadStatus =
  | 'queued'
  | 'uploading'
  | 'paused'
  | 'retrying'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'interrupted';

export interface UploadRecord {
  id: string;
  batchId: string;
  name: string;
  size: number;
  status: UploadStatus;
  transferredBytes: number;
  attempts: number;
  path?: string;
  error?: string;
  errorCode?: string;
  requestId?: string;
}

export interface UploadTask {
  result: Promise<unknown>;
  state: string;
  cancel(): void;
  pause(): void;
  resume(): void;
}

export interface UploadDependencies {
  getIdentity(forceRefresh: boolean): Promise<string>;
  upload(file: File, path: string, onProgress: (bytes: number) => void): UploadTask;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  createId?: () => string;
}

export const MAX_SELECTION_COUNT = 1000;
export const MULTIPART_THRESHOLD = 5 * 1024 * 1024;
const ACTIVE_STATUSES: UploadStatus[] = ['queued', 'uploading', 'paused', 'retrying'];

export const isActive = (record: UploadRecord) => ACTIVE_STATUSES.includes(record.status);

function errorFields(error: unknown): Record<string, unknown> {
  return error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : {};
}

export function describeUploadError(error: unknown) {
  const fields = errorFields(error);
  const code = typeof fields.name === 'string' ? fields.name : 'UploadError';
  const message =
    typeof fields.message === 'string'
      ? fields.message.slice(0, 500)
      : typeof error === 'string'
        ? error.slice(0, 500)
        : 'The upload could not be completed.';
  const metadata = errorFields(fields.$metadata ?? fields.metadata);
  const status = metadata.httpStatusCode;
  const detail = `${code} ${message}`;
  const refreshSession =
    /ExpiredToken|SessionExpired|NotAuthorizedException|UserUnAuthenticated|NoCredentials|CredentialsProviderError/i.test(
      detail
    );
  const retryable =
    refreshSession ||
    /NetworkError|network|Failed to fetch|Load failed|timeout|timed out|SlowDown|ServiceUnavailable|InternalError|RequestTimeout|ECONNRESET/i.test(
      detail
    ) ||
    status === 408 ||
    status === 429 ||
    (typeof status === 'number' && status >= 500);
  let hint = 'Use Retry to try this file again, or copy the report and send it to MAB.';
  if (refreshSession)
    hint =
      'Your sign-in could not be refreshed. Sign out and back in, then select this file again.';
  else if (/AccessDenied|Forbidden|403/.test(detail) || status === 403)
    hint =
      'AWS refused this upload. Copy the report and send it to MAB so we can check your access.';
  else if (/NotReadableError|NotFoundError/.test(detail))
    hint = 'The browser could not read this file. Keep it on a local drive and select it again.';
  else if (retryable)
    hint = 'Check your connection, keep this page open, and use Retry when you are ready.';
  return {
    code,
    message,
    hint,
    retryable,
    refreshSession,
    requestId: typeof metadata.requestId === 'string' ? metadata.requestId : undefined,
  };
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
  });
}

interface Job {
  controller: AbortController;
  task?: UploadTask;
}

/** Owns the queue outside React renders, so progress cannot start duplicate uploads. */
export class UploadManager {
  private snapshot: { records: UploadRecord[]; online: boolean };
  private listeners = new Set<() => void>();
  private jobs = new Map<string, Job>();
  private files = new Map<string, File>();
  private onlineListeners = new Set<() => void>();
  private createId: () => string;

  constructor(
    private dependencies: UploadDependencies,
    records: UploadRecord[] = []
  ) {
    this.snapshot = { records, online: true };
    this.createId = dependencies.createId ?? (() => crypto.randomUUID());
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(records = this.snapshot.records) {
    this.snapshot = { ...this.snapshot, records };
    this.listeners.forEach((listener) => listener());
  }

  private record(id: string) {
    return this.snapshot.records.find((record) => record.id === id);
  }
  private update(id: string, patch: Partial<UploadRecord>) {
    this.publish(
      this.snapshot.records.map((record) => (record.id === id ? { ...record, ...patch } : record))
    );
  }

  add(files: File[]) {
    if (files.length > MAX_SELECTION_COUNT) {
      throw new Error(`No files were added. Choose up to ${MAX_SELECTION_COUNT} files at a time.`);
    }
    const batchId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${this.createId()}`;
    const records = files.map((file) => {
      const id = this.createId();
      this.files.set(id, file);
      return {
        id,
        batchId,
        name: file.webkitRelativePath || file.name,
        size: file.size,
        status: 'queued' as const,
        transferredBytes: 0,
        attempts: 0,
      };
    });
    this.publish([...this.snapshot.records, ...records]);
    this.pump();
  }

  hasFile(id: string) {
    return this.files.has(id);
  }

  retry(id: string) {
    const record = this.record(id);
    if (
      !record ||
      !['failed', 'canceled'].includes(record.status) ||
      !this.files.has(id) ||
      this.jobs.has(id)
    )
      return;
    this.update(id, {
      status: 'queued',
      error: undefined,
      errorCode: undefined,
      requestId: undefined,
      transferredBytes: 0,
    });
    this.pump();
  }

  retryFailed() {
    this.snapshot.records
      .filter((record) => record.status === 'failed')
      .forEach((record) => this.retry(record.id));
  }

  cancel(id: string) {
    const record = this.record(id);
    const job = this.jobs.get(id);
    if (!record || !isActive(record) || job?.task?.state === 'SUCCESS') return;
    this.update(id, {
      status: 'canceled',
      error: undefined,
      errorCode: undefined,
      requestId: undefined,
    });
    job?.controller.abort();
    job?.task?.cancel();
  }

  cancelAll() {
    // Mark every pending entry first so finishing workers cannot start the next file.
    this.publish(
      this.snapshot.records.map((record) =>
        isActive(record) && this.jobs.get(record.id)?.task?.state !== 'SUCCESS'
          ? {
              ...record,
              status: 'canceled',
              error: undefined,
              errorCode: undefined,
              requestId: undefined,
            }
          : record
      )
    );
    this.jobs.forEach((job) => {
      if (job.task?.state === 'SUCCESS') return;
      job.controller.abort();
      job.task?.cancel();
    });
  }

  pause(id: string) {
    const record = this.record(id);
    const task = this.jobs.get(id)?.task;
    if (
      !task ||
      record?.status !== 'uploading' ||
      record.size <= MULTIPART_THRESHOLD ||
      record.transferredBytes === 0
    )
      return;
    task.pause();
    if (task.state === 'PAUSED') this.update(id, { status: 'paused' });
  }

  resume(id: string) {
    const task = this.jobs.get(id)?.task;
    if (!task || this.record(id)?.status !== 'paused') return;
    task.resume();
    if (task.state === 'IN_PROGRESS') this.update(id, { status: 'uploading' });
  }

  clear() {
    if (this.snapshot.records.some(isActive)) return;
    this.files.clear();
    this.publish([]);
  }

  setOnline(online: boolean) {
    if (online === this.snapshot.online) return;
    this.snapshot = { ...this.snapshot, online };
    this.publish();
    if (online) {
      this.onlineListeners.forEach((listener) => listener());
      this.pump();
    }
  }

  private waitForConnection(signal: AbortSignal): Promise<void> {
    if (this.snapshot.online) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.onlineListeners.delete(ready);
        signal.removeEventListener('abort', abort);
      };
      const ready = () => {
        cleanup();
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      this.onlineListeners.add(ready);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  private pump() {
    if (!this.snapshot.online) return;
    // Each large file already sends up to four S3 parts in parallel in the SDK.
    while (this.jobs.size < 2) {
      const next = this.snapshot.records.find(
        (record) => record.status === 'queued' && !this.jobs.has(record.id)
      );
      if (!next) return;
      const job: Job = { controller: new AbortController() };
      this.jobs.set(next.id, job);
      void this.run(next.id, job).finally(() => {
        this.jobs.delete(next.id);
        this.pump();
      });
    }
  }

  private async run(id: string, job: Job) {
    const file = this.files.get(id);
    if (!file) return;
    let refreshSession = false;
    for (let retry = 0; retry <= 2; retry++) {
      if (job.controller.signal.aborted) return;
      const attempts = this.record(id)!.attempts + 1;
      this.update(id, {
        status: 'uploading',
        attempts,
        transferredBytes: 0,
        error: undefined,
        errorCode: undefined,
        requestId: undefined,
      });
      try {
        const identity = await this.dependencies.getIdentity(refreshSession);
        if (job.controller.signal.aborted) return;
        if (!identity)
          throw Object.assign(new Error('No authenticated upload identity is available.'), {
            name: 'SessionExpired',
          });
        const record = this.record(id)!;
        const prefix = `private/${identity}/`;
        if (record.path && !record.path.startsWith(prefix)) {
          throw Object.assign(
            new Error(
              'The signed-in account changed. Sign in with the original account and select the file again.'
            ),
            { name: 'AccountChanged' }
          );
        }
        // Preserve original filenames inside a unique folder for every file and batch.
        const path = record.path ?? `${prefix}transfers/${record.batchId}/${id}/${record.name}`;
        if (new TextEncoder().encode(path).length > 1024) {
          throw Object.assign(
            new Error(
              'The filename or folder path is too long. Shorten it and select the file again.'
            ),
            { name: 'InvalidFileName' }
          );
        }
        this.update(id, { path });
        let lastProgressAt = 0;
        job.task = this.dependencies.upload(file, path, (bytes) => {
          const current = this.record(id);
          if (
            current?.status !== 'uploading' ||
            current.attempts !== attempts ||
            job.controller.signal.aborted
          )
            return;
          const now = Date.now();
          if (now - lastProgressAt < 200 && bytes < file.size) return;
          lastProgressAt = now;
          this.update(id, { transferredBytes: Math.max(0, Math.min(file.size, bytes)) });
        });
        await job.task.result;
        if (job.controller.signal.aborted) return;
        // A progress event at 100% is NOT proof that S3 completed the upload.
        this.update(id, { status: 'succeeded', transferredBytes: file.size });
        this.files.delete(id);
        return;
      } catch (error) {
        if (job.controller.signal.aborted) return;
        const detail = describeUploadError(error);
        this.update(id, {
          status: 'failed',
          error: `${detail.message} ${detail.hint}`,
          errorCode: detail.code,
          requestId: detail.requestId,
        });
        // Expired sessions get one forced refresh; transient transport/server errors get two retries.
        if (!detail.retryable || retry === 2 || (detail.refreshSession && refreshSession)) return;
        refreshSession = detail.refreshSession;
        this.update(id, { status: 'retrying' });
        try {
          await (this.dependencies.wait ?? wait)(1000 * 3 ** retry, job.controller.signal);
          await this.waitForConnection(job.controller.signal);
        } catch {
          return;
        }
      }
    }
  }
}
