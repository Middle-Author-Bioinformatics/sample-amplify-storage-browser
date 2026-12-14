# MAB client upload portal

An authenticated portal for sending project files to Middle Author Bioinformatics. React and Vite provide the frontend; Amplify Gen 2 provides Cognito sign-in and private S3 storage.

## Uploading files

- Choose files, choose a folder, or drag individual files onto the upload area. Uploads start automatically, with two files in progress at a time. Up to 1,000 files can be selected at once.
- Each file has its own progress and outcome. Larger files can be paused and resumed while this page remains open. Temporary connection/server errors get up to two automatic retries; an expired session gets one forced refresh. Use **Retry failed uploads** to retry failures without resending successes.
- The report appears automatically. Copy the full report, only successful filenames, or only failed filenames. A text download and a manual clipboard fallback are also provided. AWS error codes and request IDs, when available, are included for support.
- Keep the page open and the computer awake. Reports survive a refresh in the same tab when browser storage is available; file contents do not. Unfinished entries are marked **Interrupted** and must be selected again. Failed/interrupted means completion was not confirmed; if a connection dropped during finalization, an object may already exist in S3.
- Start a new report after saving any receipt you need. Reports contain filenames, sizes, destinations, and error details, scoped to the signed-in account in this tab's `sessionStorage`. They are not a permanent server-side upload history.

## Storage layout

New files use:

```text
private/<Cognito identity ID>/transfers/<batch ID>/<file ID>/<original filename or folder path>
```

Original filenames are retained. Unique folders prevent same-name files from overwriting one another, even within a single selection. Existing objects at the old `private/<identity>/<filename>` paths are retained. Download scripts should traverse the private prefix recursively; the receipt contains each new upload's exact path.

Access remains limited to the caller's own identity prefix. The authenticated role can also abort incomplete multipart uploads within that prefix. A lifecycle rule removes abandoned multipart parts after one day; it does not expire completed project files.

## Development and checks

Use Node.js 20.6+ or a newer version supported by your Amplify build environment.

```bash
npm ci
npx ampx sandbox
npm run dev
```

The sandbox generates the ignored `amplify_outputs.json`. Use real outputs from the intended environment when connecting to AWS; never commit test placeholders or credentials.

```bash
npm test
npm run lint
npm run build
npx tsc --noEmit -p amplify/tsconfig.json
```

Tests simulate uploads without sending project data to AWS. They cover the queue, concurrency, error handling, retries, cancellation, duplicate filenames, session refresh, offline queues, pause/resume, report recovery, React file selection and clipboard behavior, and synthesized IAM/lifecycle settings.

## Deployment and support

Deploy both frontend and backend changes through the existing Amplify Gen 2 workflow. The backend adds multipart cancellation permission and incomplete-part cleanup to the existing bucket without renaming storage or authentication resources.

Check the deployed portal with small and multipart test files, a temporary network interruption, a canceled transfer, two same-name files, and separate accounts that cannot read one another's private prefix. Confirm receipts and S3 objects agree. Live AWS logs, CORS, identity-pool configuration, and a slow multi-gigabyte transfer still need checking in the deployed environment.

See [the upload audit](docs/upload-audit.md) for original failure paths and validation limits.

Originally based on the AWS Amplify Storage Browser React+Vite starter. Licensed under MIT-0; see [LICENSE](LICENSE).

