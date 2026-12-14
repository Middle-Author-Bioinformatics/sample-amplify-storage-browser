import { PolicyStatement, type IRole } from 'aws-cdk-lib/aws-iam';
import { CfnBucket, type IBucket } from 'aws-cdk-lib/aws-s3';

export function configureMultipartUploads(
  bucket: IBucket,
  cfnBucket: CfnBucket,
  authenticatedRole: IRole
) {
  // Amplify's write permission grants PutObject, but canceling multipart uploads
  // also needs AbortMultipartUpload. Keep it scoped to the caller's own files.
  authenticatedRole.addToPrincipalPolicy(
    new PolicyStatement({
      actions: ['s3:AbortMultipartUpload'],
      resources: [bucket.arnForObjects('private/${cognito-identity.amazonaws.com:sub}/*')],
    })
  );

  // Only unfinished multipart data expires; completed project files are retained.
  cfnBucket.lifecycleConfiguration = {
    rules: [
      {
        id: 'RemoveIncompleteClientUploads',
        status: 'Enabled',
        abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
      },
    ],
  };
}
