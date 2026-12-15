import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App, NestedStack, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { FederatedPrincipal, Policy, PolicyStatement, Role } from 'aws-cdk-lib/aws-iam';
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

test('nested auth and storage stacks have no circular dependency after multipart permissions are added', () => {
  const app = new App();
  const root = new Stack(app, 'UploadNestedStackTest');
  const auth = new NestedStack(root, 'auth');
  const storage = new NestedStack(root, 'storage');
  const role = new Role(auth, 'AuthenticatedRole', {
    assumedBy: new FederatedPrincipal('cognito-identity.amazonaws.com'),
  });
  const bucket = new Bucket(storage, 'Uploads');
  // Amplify puts storage-access policies in storage, referencing the auth role.
  new Policy(storage, 'ExistingStorageAccess', {
    roles: [role],
    statements: [
      new PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [bucket.arnForObjects('private/${cognito-identity.amazonaws.com:sub}/*')],
      }),
    ],
  });
  const cfnBucket = bucket.node.defaultChild;
  assert.ok(cfnBucket instanceof CfnBucket);
  configureMultipartUploads(bucket, cfnBucket, role);

  // Synthesis must succeed with the same auth/storage split as the deployed app.
  const rootTemplate = Template.fromStack(root).toJSON();
  assert.ok(auth.nestedStackResource);
  assert.ok(storage.nestedStackResource);
  const authId = root.getLogicalId(auth.nestedStackResource);
  const storageId = root.getLogicalId(storage.nestedStackResource);
  assert.equal(
    JSON.stringify(rootTemplate.Resources[authId]).includes(storageId),
    false,
    'auth must not depend on storage, including implicit parameter references'
  );
  assert.equal(
    JSON.stringify(rootTemplate.Resources[storageId]).includes(authId),
    true,
    'storage may depend on auth, but not the reverse'
  );
  Template.fromStack(auth).resourceCountIs('AWS::IAM::Policy', 0);
  Template.fromStack(storage).hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: { Statement: [Match.objectLike({ Action: 's3:AbortMultipartUpload' })] },
  });
});
