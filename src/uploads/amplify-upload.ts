import { fetchAuthSession } from 'aws-amplify/auth';
import { uploadData } from 'aws-amplify/storage';
import type { UploadDependencies } from './upload-manager';

export const amplifyUpload: UploadDependencies = {
  async getIdentity(forceRefresh) {
    const session = await fetchAuthSession({ forceRefresh });
    if (!session.tokens || !session.credentials || !session.identityId) {
      throw Object.assign(new Error('Your upload session is no longer available.'), {
        name: 'SessionExpired',
      });
    }
    return session.identityId;
  },
  upload(file, path, onProgress) {
    return uploadData({
      path,
      data: file,
      options: {
        contentType: file.type || 'application/octet-stream',
        onProgress: ({ transferredBytes }) => onProgress(transferredBytes),
      },
    });
  },
};
