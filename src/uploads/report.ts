import { isActive, type UploadRecord, type UploadStatus } from './upload-manager';

const STATUSES: UploadStatus[] = [
  'queued',
  'uploading',
  'paused',
  'retrying',
  'succeeded',
  'failed',
  'canceled',
  'interrupted',
];
const singleLine = (value: string) => (/[\r\n\t]/.test(value) ? JSON.stringify(value) : value);

export function createUploadReport(records: UploadRecord[], account: string): string {
  const groups: [string, UploadRecord[]][] = [
    ['SUCCESSFULLY UPLOADED', records.filter((record) => record.status === 'succeeded')],
    ['FAILED — NEEDS ATTENTION', records.filter((record) => record.status === 'failed')],
    [
      'INTERRUPTED — RESELECT TO TRY AGAIN',
      records.filter((record) => record.status === 'interrupted'),
    ],
    ['CANCELED', records.filter((record) => record.status === 'canceled')],
    ['PENDING — NOT YET CONFIRMED', records.filter(isActive)],
  ];
  return [
    'Middle Author Bioinformatics — upload report',
    `Account: ${singleLine(account)}`,
    `Files selected: ${records.length}`,
    'Success means AWS confirmed completion. Pending and interrupted files are not confirmed uploads.',
    ...groups.flatMap(([heading, items]) => [
      '',
      `${heading} (${items.length})`,
      ...items.map((record) =>
        [
          `- ${singleLine(record.name)} (${record.size} bytes; ${record.status}; attempts: ${record.attempts})`,
          record.error ? `  Error: ${singleLine(record.error)}` : '',
          record.errorCode ? `  Error code: ${singleLine(record.errorCode)}` : '',
          record.requestId ? `  AWS request ID: ${singleLine(record.requestId)}` : '',
          record.path ? `  Stored path: ${singleLine(record.path)}` : '',
        ]
          .filter(Boolean)
          .join('\n')
      ),
    ]),
  ].join('\n');
}

export function fileNames(records: UploadRecord[], status: UploadStatus): string {
  return records
    .filter((record) => record.status === status)
    .map((record) => singleLine(record.name))
    .join('\n');
}

/** Only metadata is saved. Browser File objects and credentials are never serialized. */
export function restoreReport(value: string | null): UploadRecord[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (record): record is UploadRecord =>
          record !== null &&
          typeof record === 'object' &&
          typeof record.id === 'string' &&
          typeof record.batchId === 'string' &&
          typeof record.name === 'string' &&
          typeof record.size === 'number' &&
          record.size >= 0 &&
          typeof record.attempts === 'number' &&
          STATUSES.includes(record.status) &&
          [record.path, record.error, record.errorCode, record.requestId].every(
            (value) => value === undefined || typeof value === 'string'
          )
      )
      .map((record) =>
        isActive(record)
          ? {
              ...record,
              transferredBytes: 0,
              status: 'interrupted',
              error:
                'The page was closed or refreshed before completion was recorded. Select this file again to try again.',
            }
          : { ...record, transferredBytes: record.status === 'succeeded' ? record.size : 0 }
      );
  } catch {
    return [];
  }
}
