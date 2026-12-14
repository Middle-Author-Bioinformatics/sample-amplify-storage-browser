import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@aws-amplify/ui-react';
import { amplifyUpload } from './uploads/amplify-upload';
import {
  UploadManager,
  isActive,
  MAX_SELECTION_COUNT,
  MULTIPART_THRESHOLD,
  type UploadDependencies,
  type UploadStatus,
} from './uploads/upload-manager';
import { createUploadReport, fileNames, restoreReport } from './uploads/report';

interface Props {
  accountId: string;
  accountName: string;
  onSignOut: () => void;
  uploadDependencies?: UploadDependencies;
}

const labels: Record<UploadStatus, string> = {
  queued: 'Waiting',
  uploading: 'Uploading',
  paused: 'Paused',
  retrying: 'Retrying automatically',
  succeeded: 'Uploaded',
  failed: 'Failed',
  canceled: 'Canceled',
  interrupted: 'Interrupted — select again',
};

function formatSize(bytes: number) {
  if (bytes === 0) return '0 B';
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 4);
  return `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
}

export function UploadPortal({
  accountId,
  accountName,
  onSignOut,
  uploadDependencies = amplifyUpload,
}: Props) {
  const storageKey = `mab-upload-report:v1:${accountId}`;
  const [manager] = useState(() => {
    let saved: string | null = null;
    try {
      saved = sessionStorage.getItem(storageKey);
    } catch {
      /* Reports still work in memory. */
    }
    return new UploadManager(uploadDependencies, restoreReport(saved));
  });
  const { records, online } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const reportArea = useRef<HTMLTextAreaElement>(null);
  const [selectionError, setSelectionError] = useState('');
  const [copyMessage, setCopyMessage] = useState('');
  const [manualCopy, setManualCopy] = useState<string | null>(null);
  const [storageFailed, setStorageFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const active = records.some(isActive);
  const succeeded = records.filter((record) => record.status === 'succeeded').length;
  const failed = records.filter((record) => record.status === 'failed').length;
  const interrupted = records.filter((record) => record.status === 'interrupted').length;
  const retryable = records.some(
    (record) => record.status === 'failed' && manager.hasFile(record.id)
  );
  const report = createUploadReport(records, accountName);

  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '');
  }, []);

  useEffect(() => {
    const update = () => manager.setOnline(navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
      manager.cancelAll();
    };
  }, [manager]);

  useEffect(() => {
    const save = () => {
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(manager.getSnapshot().records));
        setStorageFailed(false);
      } catch {
        setStorageFailed(true);
      }
    };
    const timer = window.setTimeout(save, 300);
    window.addEventListener('pagehide', save);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', save);
    };
  }, [manager, records, storageKey]);

  useEffect(() => {
    if (!active) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(manager.getSnapshot().records));
      } catch {
        /* Optional recovery copy. */
      }
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [active, manager, storageKey]);

  useEffect(() => {
    if (manualCopy !== null) {
      reportArea.current?.focus();
      reportArea.current?.select();
    }
  }, [manualCopy]);

  const addFiles = (files: File[]) => {
    setSelectionError('');
    setManualCopy(null);
    setCopyMessage('');
    if (files.length === 0) {
      setSelectionError(
        'No readable files were selected. Use Choose files or Choose folder to try again.'
      );
      return;
    }
    try {
      manager.add(files);
    } catch (error) {
      setSelectionError(error instanceof Error ? error.message : 'These files could not be added.');
    }
  };

  const copy = async (text: string) => {
    setManualCopy(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage('Copied to clipboard.');
    } catch {
      setManualCopy(text);
      setCopyMessage(
        'Automatic copying is unavailable. The text below is selected; press Ctrl+C or ⌘C to copy it.'
      );
    }
  };

  const downloadReport = () => {
    const url = URL.createObjectURL(new Blob([report], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `MAB-upload-report-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const signOut = () => {
    if (active && !window.confirm('Uploads are still pending. Sign out and stop these uploads?'))
      return;
    manager.cancelAll();
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(manager.getSnapshot().records));
    } catch {
      /* Report remains available until sign-out. */
    }
    onSignOut();
  };

  return (
    <React.Fragment>
      <header className="header">
        <p className="welcome">Secure data transfer to Middle Author Bioinformatics</p>
        <div className="user-controls">
          <span>{accountName}</span>
          <Button onClick={signOut}>Sign out</Button>
        </div>
      </header>
      <main className="upload-container">
        <section className="upload-card" aria-labelledby="upload-heading">
          <h2 id="upload-heading">Upload project files</h2>
          <p className="upload-description">
            Choose your sequencing data or drag files below. Uploads start automatically, two files
            at a time.
          </p>
          {!online && (
            <p className="upload-alert" role="status">
              You appear to be offline. Waiting files will start when your connection returns.
            </p>
          )}
          {selectionError && (
            <p className="upload-alert" role="alert">
              {selectionError}
            </p>
          )}
          <div
            className={`upload-dropzone${dragging ? ' is-dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (
                Array.from(event.dataTransfer.items).some(
                  (item) => item.webkitGetAsEntry?.()?.isDirectory
                )
              ) {
                setSelectionError(
                  'No files were added. For folders, use Choose folder so every file is included.'
                );
                return;
              }
              addFiles(Array.from(event.dataTransfer.files));
            }}
          >
            <p>Drop files here or</p>
            <div className="upload-actions">
              <Button variation="primary" onClick={() => fileInput.current?.click()}>
                Choose files
              </Button>
              <Button onClick={() => folderInput.current?.click()}>Choose folder</Button>
            </div>
            <small>
              All file types accepted · Up to {MAX_SELECTION_COUNT.toLocaleString()} files per
              selection
            </small>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              aria-label="Select files to upload"
              onChange={(event) => {
                addFiles(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = '';
              }}
            />
            <input
              ref={folderInput}
              type="file"
              multiple
              hidden
              aria-label="Select a folder to upload"
              onChange={(event) => {
                addFiles(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = '';
              }}
            />
          </div>
          <p className="upload-note">
            Keep this page open and your computer awake until uploads finish. Interrupted files need
            to be selected again after a refresh.
          </p>
          {records.length > 0 && (
            <>
              <div className="upload-toolbar">
                <p className="upload-counts" role="status" aria-live="polite">
                  <strong>{succeeded} uploaded</strong> · {failed} failed ·{' '}
                  {records.filter(isActive).length} pending
                  {interrupted > 0 && ` · ${interrupted} interrupted`}
                  {records.some((record) => record.status === 'canceled') &&
                    ` · ${records.filter((record) => record.status === 'canceled').length} canceled`}
                </p>
                <div className="upload-actions">
                  {retryable && (
                    <Button onClick={() => manager.retryFailed()}>Retry failed uploads</Button>
                  )}
                  {!active && (
                    <Button
                      onClick={() => {
                        manager.clear();
                        setManualCopy(null);
                        setCopyMessage('');
                      }}
                    >
                      Start new report
                    </Button>
                  )}
                </div>
              </div>
              {interrupted > 0 && (
                <p className="upload-alert">
                  Some files were interrupted before completion was recorded. Check their names in
                  the report and select those files again.
                </p>
              )}
              <div className="upload-file-list" role="list" aria-label="Files in this report">
                {records.map((record) => {
                  const percent =
                    record.size > 0 ? Math.floor((100 * record.transferredBytes) / record.size) : 0;
                  const canRetry =
                    ['failed', 'canceled'].includes(record.status) && manager.hasFile(record.id);
                  return (
                    <div
                      role="listitem"
                      className={`upload-file upload-file--${record.status}`}
                      key={record.id}
                    >
                      <div className="upload-file-details">
                        <strong>{record.name}</strong>
                        <span>
                          {formatSize(record.size)} ·{' '}
                          {record.status === 'uploading' && percent === 100
                            ? 'Finishing upload'
                            : labels[record.status]}
                          {record.status === 'uploading' && percent < 100 && ` (${percent}%)`}
                        </span>
                        {record.status === 'uploading' && (
                          <progress
                            value={record.transferredBytes}
                            max={record.size || 1}
                            aria-label={`Upload progress for ${record.name}`}
                          />
                        )}
                        {record.error && <p className="upload-error">{record.error}</p>}
                        {(record.status === 'failed' || record.status === 'canceled') &&
                          !manager.hasFile(record.id) && (
                            <p className="upload-error">Select this file again to try again.</p>
                          )}
                      </div>
                      <div className="upload-actions">
                        {record.status === 'uploading' &&
                          record.size > MULTIPART_THRESHOLD &&
                          record.transferredBytes > 0 && (
                            <Button
                              size="small"
                              onClick={() => manager.pause(record.id)}
                              ariaLabel={`Pause ${record.name}`}
                            >
                              Pause
                            </Button>
                          )}
                        {record.status === 'paused' && (
                          <Button
                            size="small"
                            onClick={() => manager.resume(record.id)}
                            ariaLabel={`Resume ${record.name}`}
                          >
                            Resume
                          </Button>
                        )}
                        {canRetry && (
                          <Button
                            size="small"
                            onClick={() => manager.retry(record.id)}
                            ariaLabel={`Retry ${record.name}`}
                          >
                            Retry
                          </Button>
                        )}
                        {isActive(record) && (
                          <Button
                            size="small"
                            onClick={() => manager.cancel(record.id)}
                            ariaLabel={`Cancel ${record.name}`}
                          >
                            Cancel
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <section className="upload-report" aria-labelledby="report-heading">
                <h3 id="report-heading">Upload report</h3>
                <p>
                  Your successful, failed, and pending files are listed automatically below. Copy
                  this report to share it with MAB.
                </p>
                <div className="upload-actions">
                  <Button
                    onClick={() => {
                      void copy(report);
                    }}
                  >
                    Copy report
                  </Button>
                  <Button
                    isDisabled={succeeded === 0}
                    onClick={() => {
                      void copy(fileNames(records, 'succeeded'));
                    }}
                  >
                    Copy successful files
                  </Button>
                  <Button
                    isDisabled={failed === 0}
                    onClick={() => {
                      void copy(fileNames(records, 'failed'));
                    }}
                  >
                    Copy failed files
                  </Button>
                  <Button onClick={downloadReport}>Download report</Button>
                </div>
                <p className="copy-status" role="status" aria-live="polite">
                  {copyMessage}
                </p>
                <textarea
                  ref={reportArea}
                  readOnly
                  rows={12}
                  value={manualCopy ?? report}
                  aria-label="Upload report text"
                />
                {manualCopy !== null && (
                  <Button size="small" onClick={() => setManualCopy(null)}>
                    Show full report
                  </Button>
                )}
                {storageFailed && (
                  <p className="upload-alert">
                    This browser could not save the report between refreshes. Copy or download it
                    before leaving.
                  </p>
                )}
              </section>
            </>
          )}
        </section>
      </main>
      <footer>© Middle Author Bioinformatics</footer>
    </React.Fragment>
  );
}
