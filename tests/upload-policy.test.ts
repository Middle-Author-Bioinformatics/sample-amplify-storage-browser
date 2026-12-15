import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { FederatedPrincipal, Role } from 'aws-cdk-lib/aws-iam';
import { Bucket, CfnBucket } from 'aws-cdk-lib/aws-s3';
import { configureMultipartUploads } from '../amplify/storage/upload-support';

test('multipart cancellation is limited to the caller and lifecycle cleanup retains completed files', () => {
  const app = new App();
  const stack = new Stack(app, 'UploadPolicyTest');
  const bucket = new Bucket(stack, 'Uploads');
  const role = new Role(stack, 'AuthenticatedRole', {
    assumedBy: new FederatedPrincipal('cognito-identity.amazonaws.com'),
  });
  const cfnBucket = bucket.node.defaultChild;
  assert.ok(cfnBucket instanceof CfnBucket);
  configureMultipartUploads(bucket, cfnBucket, role);
  const template = Template.fromStack(stack);
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: {
      Statement: [
        Match.objectLike({
          Action: 's3:AbortMultipartUpload',
          Effect: 'Allow',
          Resource: {
            'Fn::Join': [
              '',
              [Match.anyValue(), '/private/${cognito-identity.amazonaws.com:sub}/*'],
            ],
          },
        }),
      ],
    },
  });
  template.hasResourceProperties('AWS::S3::Bucket', {
    LifecycleConfiguration: {
      Rules: [
        {
          Id: 'RemoveIncompleteClientUploads',
          Status: 'Enabled',
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
        },
      ],
    },
  });
  const serialized = JSON.stringify(template.toJSON());
  assert.ok(!serialized.includes('s3:DeleteObject'));
  assert.ok(!serialized.includes('ExpirationInDays'));
});
