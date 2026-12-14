import { defineBackend } from '@aws-amplify/backend';
import { auth } from './auth/resource';
import { storage } from './storage/resource';
import { configureMultipartUploads } from './storage/upload-support';

const backend = defineBackend({
  auth,
  storage,
});

const { cfnIdentityPool } = backend.auth.resources.cfnResources;
cfnIdentityPool.allowUnauthenticatedIdentities = false;
configureMultipartUploads(
  backend.storage.resources.bucket,
  backend.storage.resources.cfnResources.cfnBucket,
  backend.auth.resources.authenticatedUserIamRole
);
