import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement } from 'react';
import { JSDOM } from 'jsdom';
import type { UploadDependencies, UploadTask } from '../src/uploads/upload-manager';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://uploads.example.com',
});
Object.defineProperties(globalThis, {
  window: { value: dom.window, configurable: true },
  document: { value: dom.window.document, configurable: true },
  navigator: { value: dom.window.navigator, configurable: true },
  sessionStorage: { value: dom.window.sessionStorage, configurable: true },
  HTMLElement: { value: dom.window.HTMLElement, configurable: true },
  Node: { value: dom.window.Node, configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, writable: true, configurable: true },
});

const { render, screen, fireEvent, waitFor, cleanup, act } = await import('@testing-library/react');
const { UploadPortal } = await import('../src/UploadPortal');

function fakeBackend() {
  const tasks: { task: UploadTask; succeed: () => void; fail: () => void }[] = [];
  const dependencies: UploadDependencies = {
    getIdentity: async () => 'identity-one',
    upload(_file, path) {
      let succeed!: () => void;
      let fail!: () => void;
      const result = new Promise<unknown>((resolve, reject) => {
        succeed = () => {
          task.state = 'SUCCESS';
          resolve({ path });
        };
        fail = () => {
          task.state = 'ERROR';
          reject(Object.assign(new Error('Forbidden'), { name: 'AccessDenied' }));
        };
      });
      const task: UploadTask = {
        state: 'IN_PROGRESS',
        result,
        pause() {
          task.state = 'PAUSED';
        },
        resume() {
          task.state = 'IN_PROGRESS';
        },
        cancel() {
          fail();
        },
      };
      tasks.push({ task, succeed, fail });
      return task;
    },
  };
  return { dependencies, tasks };
}

const choose = (files: File[]) =>
  fireEvent.change(screen.getByLabelText('Select files to upload'), { target: { files } });
const textArea = () =>
  screen.getByRole('textbox', { name: 'Upload report text' }) as HTMLTextAreaElement;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

test('renders real per-file outcomes and copies successful and failed filenames separately', async () => {
  const backend = fakeBackend();
  let copied = '';
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: async (text: string) => {
        copied = text;
      },
    },
    configurable: true,
  });
  render(
    createElement(UploadPortal, {
      accountId: 'account-one',
      accountName: 'client@example.com',
      onSignOut() {},
      uploadDependencies: backend.dependencies,
    })
  );
  choose([new File(['ok'], 'good.fastq.gz'), new File(['bad'], 'bad.fastq.gz')]);
  await waitFor(() => assert.equal(backend.tasks.length, 2));
  await act(async () => {
    backend.tasks[0].succeed();
    backend.tasks[1].fail();
  });
  assert.match(textArea().value, /SUCCESSFULLY UPLOADED \(1\)/);
  assert.match(textArea().value, /FAILED — NEEDS ATTENTION \(1\)/);
  assert.ok(screen.getByRole('button', { name: 'Retry failed uploads' }));
  fireEvent.click(screen.getByRole('button', { name: 'Copy successful files' }));
  await waitFor(() => assert.equal(copied, 'good.fastq.gz'));
  fireEvent.click(screen.getByRole('button', { name: 'Copy failed files' }));
  await waitFor(() => assert.equal(copied, 'bad.fastq.gz'));
  fireEvent.click(screen.getByRole('button', { name: 'Copy report' }));
  await waitFor(() => assert.match(copied, /Account: client@example.com/));
});

test('clipboard denial exposes and selects the requested text for manual copying', async () => {
  const backend = fakeBackend();
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: async () => {
        throw new Error('Permission denied');
      },
    },
    configurable: true,
  });
  render(
    createElement(UploadPortal, {
      accountId: 'account-one',
      accountName: 'client',
      onSignOut() {},
      uploadDependencies: backend.dependencies,
    })
  );
  choose([new File(['ok'], 'good.fastq.gz')]);
  await waitFor(() => assert.equal(backend.tasks.length, 1));
  await act(async () => backend.tasks[0].succeed());
  fireEvent.click(screen.getByRole('button', { name: 'Copy successful files' }));
  await waitFor(() => assert.equal(textArea().value, 'good.fastq.gz'));
  assert.equal(textArea().selectionStart, 0);
  assert.equal(textArea().selectionEnd, 'good.fastq.gz'.length);
  assert.match(screen.getByText(/Automatic copying is unavailable/).textContent!, /Ctrl\+C/);
  fireEvent.click(screen.getByRole('button', { name: 'Show full report' }));
  assert.match(textArea().value, /SUCCESSFULLY UPLOADED \(1\)/);
});

test('restores the account report after refresh and never treats an interrupted file as successful', async () => {
  const backend = fakeBackend();
  sessionStorage.setItem(
    'mab-upload-report:v1:account-one',
    JSON.stringify([
      {
        id: 'a',
        batchId: 'batch',
        name: 'completed',
        size: 2,
        attempts: 1,
        transferredBytes: 2,
        status: 'succeeded',
      },
      {
        id: 'b',
        batchId: 'batch',
        name: 'interrupted',
        size: 2,
        attempts: 1,
        transferredBytes: 1,
        status: 'uploading',
      },
    ])
  );
  render(
    createElement(UploadPortal, {
      accountId: 'account-one',
      accountName: 'client',
      onSignOut() {},
      uploadDependencies: backend.dependencies,
    })
  );
  assert.match(textArea().value, /SUCCESSFULLY UPLOADED \(1\)/);
  assert.match(textArea().value, /INTERRUPTED — RESELECT TO TRY AGAIN \(1\)/);
  assert.equal(backend.tasks.length, 0);
  cleanup();
  render(
    createElement(UploadPortal, {
      accountId: 'another-account',
      accountName: 'someone else',
      onSignOut() {},
      uploadDependencies: backend.dependencies,
    })
  );
  assert.equal(screen.queryByRole('textbox', { name: 'Upload report text' }), null);
});

test('rejects dropped folders explicitly and supports choosing a complete folder', async () => {
  const backend = fakeBackend();
  const { container } = render(
    createElement(UploadPortal, {
      accountId: 'account-one',
      accountName: 'client',
      onSignOut() {},
      uploadDependencies: backend.dependencies,
    })
  );
  fireEvent.drop(container.querySelector('.upload-dropzone')!, {
    dataTransfer: { files: [], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] },
  });
  assert.match(screen.getByRole('alert').textContent!, /No files were added/);
  const folder = screen.getByLabelText('Select a folder to upload');
  assert.ok(folder.hasAttribute('webkitdirectory'));
  const file = new File(['data'], 'sample.fastq.gz');
  Object.defineProperty(file, 'webkitRelativePath', { value: 'project/sample.fastq.gz' });
  fireEvent.change(folder, { target: { files: [file] } });
  await waitFor(() => assert.equal(backend.tasks.length, 1));
  await act(async () => backend.tasks[0].succeed());
  assert.match(textArea().value, /project\/sample.fastq.gz/);
});

test('warns before leaving with active uploads and does not silently sign the user out', async () => {
  const backend = fakeBackend();
  let signedOut = 0;
  dom.window.confirm = () => false;
  render(
    createElement(UploadPortal, {
      accountId: 'account-one',
      accountName: 'client',
      onSignOut() {
        signedOut++;
      },
      uploadDependencies: backend.dependencies,
    })
  );
  choose([new File(['data'], 'pending')]);
  await waitFor(() => assert.equal(backend.tasks.length, 1));
  const event = new dom.window.Event('beforeunload', { cancelable: true });
  dom.window.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  assert.equal(signedOut, 0);
  dom.window.confirm = () => true;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sign out' })));
  assert.equal(signedOut, 1);
  const saved = JSON.parse(sessionStorage.getItem('mab-upload-report:v1:account-one')!);
  assert.equal(saved[0].status, 'canceled');
});

test('shows offline status and starts a waiting selection when the connection returns', async () => {
  const backend = fakeBackend();
  Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  render(
    createElement(UploadPortal, {
      accountId: 'account-one',
      accountName: 'client',
      onSignOut() {},
      uploadDependencies: backend.dependencies,
    })
  );
  choose([new File(['data'], 'waiting')]);
  assert.equal(backend.tasks.length, 0);
  assert.ok(screen.getByText(/You appear to be offline/));
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  fireEvent(dom.window, new dom.window.Event('online'));
  await waitFor(() => assert.equal(backend.tasks.length, 1));
  await act(async () => backend.tasks[0].succeed());
});
