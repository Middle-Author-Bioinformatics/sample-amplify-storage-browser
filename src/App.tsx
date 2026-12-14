import './App.css';

import config from '../amplify_outputs.json';
import { Amplify } from 'aws-amplify';
import { Authenticator } from '@aws-amplify/ui-react';
import { UploadPortal } from './UploadPortal';

import '@aws-amplify/ui-react/styles.css';

Amplify.configure(config);

function App() {
  return (
    <div className="portal">
      <div className="brand-bar">
        <img src="/mab-logo.png" alt="Middle Author Bioinformatics" className="mab-logo" />
      </div>

      <Authenticator>
        {({ signOut, user }) => (
          <UploadPortal
            key={user?.userId || user?.username}
            accountId={user?.userId || user?.username || ''}
            accountName={user?.signInDetails?.loginId || user?.username || ''}
            onSignOut={() => signOut?.()}
          />
        )}
      </Authenticator>
    </div>
  );
}

export default App;
