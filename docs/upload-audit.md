# Upload reliability audit

Reviewed December 14, 2026, against upstream commit `dd01a0decc52005717cd002fecdaad7b1c2ce82b`.

This is a source and dependency audit. Production AWS settings, S3 request logs, and affected clients' sessions were not accessed. The failure paths below are confirmed in the code and pinned packages; identifying which one affected a particular client requires that client's report or AWS logs.

## Findings

| Finding | Original implementation | Consequence |
| --- | --- | --- |
| Every queued file starts immediately | `src/App.tsx` allows 1,000 files. The lockfile pins `ui-react-storage` 3.9.1, whose `useUploadFiles` hook loops over every queued file without a file-concurrency limit. Storage SDK 6.8.1 sends up to four parts per large file. | A large selection can flood browser connections and contend for bandwidth. This is a likely contributor to stalled/failed transfers on slower connections. `maxFileCount` limits selection size, not concurrent transfers. |
| Transfer errors can remain displayed as uploads | The pinned UI package's rejection handler calls optional `onUploadError` without transitioning the file to its error state. The app supplies no handler. The package's `uploadFile` helper also awaits input/session preparation before installing its task rejection handler. | Transfer or preparation errors may leave files appearing stuck without an actionable per-file failure report. |
| Same-name uploads target the same object | The original destination is `private/${identityId}/${file.name}`, without a unique folder or overwrite prevention. The UI reducer also uses `${Date.now()}-${file.name}` for its internal ID. | A later file can overwrite an earlier same-name file, appearing to be missing. Same-name files added in the same millisecond can share a UI ID and receive each other's state updates. |
| No retained receipt or safe refresh recovery | The app stores no selected-file metadata or outcomes. `isResumable` exposes in-page pause/resume, rather than restoring selected files after closing the page. | A refresh loses the selection and outcome list, leaving users unsure which files to resend. |
| Multipart cancellation permission is missing | The access rule grants `read` and `write`. The pinned backend maps `write` to `s3:PutObject`; cancellation also needs `s3:AbortMultipartUpload`. No lifecycle cleanup is configured. | Canceled uploads can leave abandoned multipart parts. This is a cleanup issue, not proof that the original upload was refused. |

Evidence: original `src/App.tsx`, `amplify/backend.ts`, `amplify/storage/resource.ts`, and `package-lock.json`; installed `ui-react-storage` files `hooks/useUploadFiles/useUploadFiles`, `hooks/useFileUploader/reducer`, and `utils/uploadFile`; Storage SDK files `uploadData/multipart/uploadHandlers` and `utils/constants`; backend-storage `storage_access_policy_factory`.

Official references:

- [FileUploader behavior and callbacks](https://ui.docs.amplify.aws/react/connected-components/storage/fileuploader)
- [Amplify upload API and multipart behavior](https://docs.amplify.aws/react/frontend/storage/upload-files/)
- [S3 multipart permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html)
- [Incomplete multipart cleanup](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html)

## Changes

- Replaced the uncontrolled file-start loop with a two-file queue using the existing Amplify upload API. SDK multipart support is retained.
- Transport/server failures retry twice, after one and three seconds. Expired sessions get one forced refresh. Permission and validation errors fail visibly. Manual retries preserve the destination and do not resend successful files.
- Unique batch and file folders preserve original filenames and prevent overwrites. File contents are not read into memory to generate names.
- Reports appear automatically and separate successful, failed, interrupted, canceled, and pending entries. Only a resolved task counts as successful; 100% progress does not. Reports include sizes, attempt counts, paths, and available AWS error codes/request IDs.
- Users can copy the full report or success/failure filename lists, select text manually if the clipboard is blocked, or download a text receipt.
- Account-scoped report metadata survives a refresh in the same tab when `sessionStorage` is available. Unfinished records become interrupted. No credentials or file contents are stored in receipts.
- Added folder selection, explicit rejection of dropped folders that would otherwise be incomplete, offline queuing, navigation/sign-out protection, and individual retry/cancel/pause/resume controls.
- Added multipart-abort permission scoped to the caller's private prefix and a one-day rule for unfinished multipart data. Existing storage/auth names and completed files are retained.

## Validation and remaining checks

Automated checks cover concurrency, duplicate names, error paths, session refresh, retry destinations, cancellation races, offline work, pause/resume, report recovery, React selection and clipboard behavior, and synthesized IAM/lifecycle rules. Frontend and backend TypeScript checks are run separately.

The tests simulate uploads. They do not establish production permissions, network reliability for a particular client, or completion of a real large upload. Check the deployed portal with small and multipart files, a network interruption, cancellation, same-name files, and separate accounts. Confirm receipts against actual S3 objects, then test a slow multi-gigabyte transfer.

A failed/interrupted result means the browser did not confirm completion. If a connection drops after S3 accepted a file, an object may already exist. The report's exact destination makes that case traceable. Selecting a file again after refresh uses a new unique destination and may create another copy of an already-stored but unconfirmed object.

Report recovery is a same-tab convenience, not permanent server-side audit logging or automatic continuation after browser restart. File data must be selected again after refresh. A paused multipart file occupies one queue slot until resumed or canceled.

The backend change needs an Amplify backend deployment; a frontend-only deployment will not add cancellation permission or cleanup. Downstream downloaders that assume files live directly under `private/<identity>/` must traverse the new transfer folders recursively.

## Deployment follow-up: auth/storage dependency cycle

The first implementation used `authenticatedRole.addToPrincipalPolicy` for multipart cancellation. CDK placed that policy in auth's default role policy, which referenced the storage bucket. Storage's generated access policy already referenced the auth role. Together these references produced an auth/storage nested-stack cycle and prevented the CloudFormation changeset from being created.

The cancellation grant is now an explicit `AWS::IAM::Policy` owned by the existing storage stack and attached to the authenticated role. Its permission remains limited to `s3:AbortMultipartUpload` under the caller's own private prefix. The existing bucket and lifecycle rule are unchanged by this correction.

The original policy test used a single stack and missed the dependency problem. A new regression test synthesizes separate auth and storage nested stacks, including storage's pre-existing role grant. It reproduces the undeployable cycle before the fix and checks the corrected template for both explicit and implicit cross-stack references. This validates the template structure locally; a successful hosted deployment still needs to be confirmed in Amplify.
