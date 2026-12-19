// A dialer: register, call a number or client, answer, mute, keypad, hang up.

import { useEffect, useState } from 'react';
import type { Call } from '@voicetel.com/voiceml-rtc';
import { useDevice } from './useDevice';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

async function fetchToken(identity: string): Promise<string> {
  // The token server example; see ../token-server.
  const response = await fetch(`/api/voiceml/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = (await response.json()) as { token: string };
  return token;
}

export function Dialer({ identity }: { identity: string }) {
  const device = useDevice(() => fetchToken(identity));
  const [to, setTo] = useState('');

  return (
    <section>
      <p>
        Device: <strong>{device.status}</strong>
        {device.identity ? ` as ${device.identity}` : ''}{' '}
        {device.status !== 'registered' && (
          <button onClick={() => void device.register()}>Register as {identity}</button>
        )}
      </p>

      {device.incoming && (
        <p>
          Incoming call from <strong>{device.incoming.parameters.From}</strong>{' '}
          <button onClick={device.accept}>Accept</button>
          <button onClick={device.reject}>Reject</button>
        </p>
      )}

      {device.call ? (
        <ActiveCall call={device.call} />
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void device.connect({ To: to });
          }}
        >
          <input value={to} onChange={(event) => setTo(event.target.value)} placeholder="+12025550123 or client:bob" />
          <button type="submit" disabled={device.status !== 'registered' || !to}>
            Call
          </button>
        </form>
      )}

      {device.error && <p role="alert">{device.error}</p>}
    </section>
  );
}

function ActiveCall({ call }: { call: Call }) {
  const [muted, setMuted] = useState(call.isMuted());
  const [status, setStatus] = useState(call.status());

  // Follow the call's own events; remove the listeners when it changes.
  useEffect(() => {
    const onMute = (isMuted: boolean) => setMuted(isMuted);
    const onStatus = () => setStatus(call.status());
    call.on('mute', onMute);
    call.on('ringing', onStatus);
    call.on('accept', onStatus);
    call.on('reconnecting', onStatus);
    call.on('reconnected', onStatus);
    return () => {
      call.off('mute', onMute);
      call.off('ringing', onStatus);
      call.off('accept', onStatus);
      call.off('reconnecting', onStatus);
      call.off('reconnected', onStatus);
    };
  }, [call]);

  return (
    <div>
      <p>
        Call: <strong>{status}</strong>{' '}
        <button onClick={() => call.mute(!muted)}>{muted ? 'Unmute' : 'Mute'}</button>
        <button onClick={() => call.disconnect()}>Hang up</button>
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 3rem)', gap: '0.25rem' }}>
        {KEYS.map((key) => (
          <button key={key} onClick={() => call.sendDigits(key)}>
            {key}
          </button>
        ))}
      </div>
    </div>
  );
}
