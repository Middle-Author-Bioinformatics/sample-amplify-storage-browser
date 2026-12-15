import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  UploadManager,
  MAX_SELECTION_COUNT,
  describeUploadError,
  type UploadDependencies,
  type UploadTask,
} from '../src/uploads/upload-manager';
import { createUploadReport, fileNames, restoreReport } from '../src/uploads/report';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const file = (name = 'sample.fastq.gz', size = 10) => new File([new Uint8Array(size)], name);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function harness(overrides: Partial<UploadDependencies> = {}) {
  let sequence = 0;
  const calls: {
    path: string;
    file: File;
    progress: (bytes: number) => void;
    task: UploadTask;
    succeed: () => void;
    fail: (error: unknown) => void;
  }[] = [];
  const dependencies: UploadDependencies = {
    createId: () => `id-${++sequence}`,
    getIdentity: async () => 'identity-one',
    wait: async () => {},
    upload(file, path, progress) {
      const result = deferred<unknown>();
      const task: UploadTask = {
        state: 'IN_PROGRESS',
        result: result.promise,
        pause() {
          task.state = 'PAUSED';
        },
        resume() {
          task.state = 'IN_PROGRESS';
        },
        cancel() {
          task.state = 'CANCELED';
          result.reject(new Error('Canceled'));
        },
      };
      calls.push({
        file,
        path,
        progress,
        task,
        succeed() {
          task.state = 'SUCCESS';
          result.resolve({ path });
        },
        fail(error) {
          task.state = 'ERROR';
          result.reject(error);
        },
      });
      return task;
    },
    ...overrides,
  };
  const manager = new UploadManager(dependencies);
  return { calls, manager, records: () => manager.getSnapshot().records };
}

test('limits uploads to two files and only starts the next after completion', async () => {
  const h = harness();
  h.manager.add([file('a'), file('b'), file('c'), file('d')]);
  await flush();
  assert.equal(h.calls.length, 2);
  h.calls[0].progress(10);
  assert.equal(h.records()[0].status, 'uploading', '100% progress must not count as success');
  h.calls[0].succeed();
  await flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.records()[0].status, 'succeeded');
  assert.equal(h.records()[3].status, 'queued');
  h.manager.cancelAll();
  await flush();
});

test('keeps same-name files distinct within and across selections, preserving original names', async () => {
  const h = harness();
  h.manager.add([file('same.fastq.gz'), file('same.fastq.gz')]);
  await flush();
  assert.notEqual(h.calls[0].path, h.calls[1].path);
  assert.ok(h.calls.every((call) => call.path.endsWith('/same.fastq.gz')));
  h.calls.forEach((call) => call.succeed());
  await flush();
  h.manager.add([file('same.fastq.gz')]);
  await flush();
  assert.equal(new Set(h.calls.map((call) => call.path)).size, 3);
  h.calls[2].succeed();
  await flush();
});

test('retries transient errors twice, preserves the destination, and records an exhausted failure', async () => {
  const h = harness();
  h.manager.add([file()]);
  await flush();
  for (let i = 0; i < 3; i++) {
    h.calls[i].fail(
      Object.assign(new Error('Failed to fetch'), {
        name: 'NetworkError',
        $metadata: { requestId: 'request-123' },
      })
    );
    await flush();
  }
  assert.equal(h.calls.length, 3);
  assert.equal(new Set(h.calls.map((call) => call.path)).size, 1);
  assert.equal(h.records()[0].status, 'failed');
  assert.equal(h.records()[0].attempts, 3);
  assert.equal(h.records()[0].requestId, 'request-123');
  assert.match(
    createUploadReport(h.records(), 'user@example.com'),
    /FAILED — NEEDS ATTENTION \(1\)/
  );
});

test('does not automatically retry access-denied errors, and captures support details', async () => {
  const h = harness();
  h.manager.add([file()]);
  await flush();
  h.calls[0].fail(
    Object.assign(new Error('Forbidden'), {
      name: 'AccessDenied',
      metadata: { httpStatusCode: 403, requestId: 's3-request' },
    })
  );
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.records()[0].status, 'failed');
  assert.match(h.records()[0].error!, /check your access/);
  assert.match(createUploadReport(h.records(), 'user'), /AWS request ID: s3-request/);
});

test('refreshes an expired session once and never uploads to an undefined identity', async () => {
  const forced: boolean[] = [];
  const h = harness({
    getIdentity: async (force) => {
      forced.push(force);
      return force ? 'identity-one' : '';
    },
  });
  h.manager.add([file()]);
  await flush();
  assert.deepEqual(forced, [false, true]);
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].path.startsWith('private/identity-one/'));
  h.calls[0].succeed();
  await flush();
});

test('a persistently expired session fails after one refresh', async () => {
  const forced: boolean[] = [];
  const h = harness({
    getIdentity: async (force) => {
      forced.push(force);
      return '';
    },
  });
  h.manager.add([file()]);
  await flush();
  assert.deepEqual(forced, [false, true]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.records()[0].status, 'failed');
});

test('manual retry only requeues failed files and never reuploads successful files', async () => {
  const h = harness();
  h.manager.add([file('ok'), file('failed')]);
  await flush();
  h.calls[0].succeed();
  h.calls[1].fail(new Error('Not allowed'));
  await flush();
  h.manager.retryFailed();
  await flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].file.name, 'failed');
  h.calls[2].succeed();
  await flush();
  assert.equal(h.records().filter((record) => record.status === 'succeeded').length, 2);
  assert.equal(h.records().filter((record) => record.status === 'failed').length, 0);
});

test('cancel during session preparation stops the file before upload starts', async () => {
  const identity = deferred<string>();
  const h = harness({ getIdentity: () => identity.promise });
  h.manager.add([file()]);
  h.manager.cancel(h.records()[0].id);
  identity.resolve('identity-one');
  await flush();
  assert.equal(h.calls.length, 0);
  assert.equal(h.records()[0].status, 'canceled');
});

test('cancellation stops automatic retries and leaves no queued work', async () => {
  const sleeping = deferred<void>();
  const h = harness({
    wait: (_ms, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        void sleeping.promise.then(resolve);
      }),
  });
  h.manager.add([file('a'), file('b'), file('c')]);
  await flush();
  h.calls[0].fail(new Error('Failed to fetch'));
  await flush();
  assert.equal(h.records()[0].status, 'retrying');
  h.manager.cancelAll();
  await flush();
  assert.ok(h.records().every((record) => record.status === 'canceled'));
  assert.equal(h.calls.length, 2);
});

test('a completed task remains successful when sign-out races with its result callback', async () => {
  const h = harness();
  h.manager.add([file()]);
  await flush();
  h.calls[0].succeed();
  h.manager.cancelAll();
  await flush();
  assert.equal(h.records()[0].status, 'succeeded');
});

test('offline queues wait for reconnection and cancellation works while offline', async () => {
  const h = harness();
  h.manager.setOnline(false);
  h.manager.add([file('a'), file('b')]);
  await flush();
  assert.equal(h.calls.length, 0);
  h.manager.cancel(h.records()[0].id);
  h.manager.setOnline(true);
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].file.name, 'b');
  h.calls[0].succeed();
  await flush();
});

test('multipart pause and resume retain the same task', async () => {
  const h = harness();
  h.manager.add([file('large', 6 * 1024 * 1024)]);
  await flush();
  const id = h.records()[0].id;
  h.calls[0].progress(1024);
  h.manager.pause(id);
  assert.equal(h.records()[0].status, 'paused');
  h.manager.resume(id);
  assert.equal(h.records()[0].status, 'uploading');
  assert.equal(h.calls.length, 1);
  h.calls[0].succeed();
  await flush();
});

test('synchronous upload errors become failures and do not stall the queue', async () => {
  const h = harness({
    upload() {
      throw Object.assign(new Error('Cannot read file'), { name: 'NotReadableError' });
    },
  });
  h.manager.add([file('a'), file('b'), file('c')]);
  await flush();
  assert.ok(h.records().every((record) => record.status === 'failed'));
  assert.ok(h.records().every((record) => record.error!.includes('local drive')));
});

test('rejects excessive selections explicitly and preserves the existing report', async () => {
  const h = harness();
  h.manager.setOnline(false);
  h.manager.add([file()]);
  assert.throws(
    () => h.manager.add(Array(MAX_SELECTION_COUNT + 1).fill(file())),
    /No files were added/
  );
  assert.equal(h.records().length, 1);
  h.manager.cancelAll();
});

test('refresh recovery distinguishes interrupted uploads from successful and failed files', async () => {
  const h = harness();
  h.manager.add([file('completed'), file('bad'), file('pending')]);
  await flush();
  h.calls[0].succeed();
  h.calls[1].fail(new Error('Not allowed'));
  await flush();
  const restored = restoreReport(JSON.stringify(h.records()));
  assert.deepEqual(
    restored.map((record) => record.status),
    ['succeeded', 'failed', 'interrupted']
  );
  const manager = new UploadManager(
    {
      getIdentity: async () => '',
      upload() {
        throw new Error('Must not upload restored metadata');
      },
    },
    restored
  );
  manager.retryFailed();
  assert.equal(manager.hasFile(restored[1].id), false);
  const text = createUploadReport(restored, 'user');
  assert.match(text, /SUCCESSFULLY UPLOADED \(1\)/);
  assert.match(text, /FAILED — NEEDS ATTENTION \(1\)/);
  assert.match(text, /INTERRUPTED — RESELECT TO TRY AGAIN \(1\)/);
  assert.equal(fileNames(restored, 'failed'), 'bad');
  h.manager.cancelAll();
  await flush();
});

test('report handles invalid saved data and quotes filenames containing line breaks', async () => {
  assert.deepEqual(restoreReport('not-json'), []);
  assert.deepEqual(restoreReport('{}'), []);
  assert.deepEqual(restoreReport('[{"status":"succeeded"}]'), []);
  const h = harness();
  h.manager.add([file('name\nFAILED (10)')]);
  await flush();
  h.calls[0].succeed();
  await flush();
  assert.equal(fileNames(h.records(), 'succeeded'), '"name\\nFAILED (10)"');
});

test('does not retry a destination belonging to a different authenticated identity', async () => {
  let identity = 'identity-one';
  const h = harness({ getIdentity: async () => identity });
  h.manager.add([file()]);
  await flush();
  h.calls[0].fail(new Error('Not allowed'));
  await flush();
  identity = 'identity-two';
  h.manager.retryFailed();
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.records()[0].errorCode, 'AccountChanged');
});

test('normalizes transport, service, and authentication errors without serializing credentials', () => {
  assert.equal(describeUploadError({ name: 'SlowDown', message: 'Rate limited' }).retryable, true);
  assert.equal(describeUploadError({ $metadata: { httpStatusCode: 503 } }).retryable, true);
  assert.equal(
    describeUploadError({ name: 'ExpiredToken', message: 'Expired' }).refreshSession,
    true
  );
  assert.equal(
    describeUploadError({ name: 'Error', message: 'Validation failed' }).retryable,
    false
  );
  assert.equal(describeUploadError(null).code, 'UploadError');
});
