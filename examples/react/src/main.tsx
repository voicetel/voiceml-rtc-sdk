import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Dialer } from './Dialer';

function App() {
  const [identity, setIdentity] = useState('alice');
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: '32rem', margin: '2rem auto' }}>
      <h1>VoiceML RTC + React</h1>
      <label>
        Identity <input value={identity} onChange={(event) => setIdentity(event.target.value)} />
      </label>
      {/* The identity is read when you click Register, and on each token renewal. */}
      <Dialer identity={identity} />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
