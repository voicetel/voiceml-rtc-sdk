// useDevice: one VoiceML Device for the lifetime of a component, with its
// state and its current call as React state.
//
//   const { state, call, incoming, register, connect, error } = useDevice(fetchToken);
//
// The device is created on register() (from a click, so the browser lets it
// play audio) and destroyed when the component unmounts.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Device, isVoiceMLError, type Call } from '@voicetel.com/voiceml-rtc';

export type DeviceStatus = 'idle' | 'registering' | 'registered' | 'unregistered' | 'destroyed';

export interface UseDevice {
  /** Where the device is: idle until register() is called. */
  status: DeviceStatus;
  /** Who the device is registered as. */
  identity: string | null;
  /** The call in progress or being placed, if any. */
  call: Call | null;
  /** An incoming call waiting to be accepted or rejected, if any. */
  incoming: Call | null;
  /** The last error, formatted for display. */
  error: string | null;
  register: () => Promise<void>;
  connect: (params: Record<string, string>) => Promise<void>;
  accept: () => void;
  reject: () => void;
}

function describe(error: unknown): string {
  if (isVoiceMLError(error)) return `${error.code} ${error.name}: ${error.description}`;
  return error instanceof Error ? error.message : String(error);
}

export function useDevice(fetchToken: () => Promise<string>): UseDevice {
  const deviceRef = useRef<Device | null>(null);
  const [status, setStatus] = useState<DeviceStatus>('idle');
  const [identity, setIdentity] = useState<string | null>(null);
  const [call, setCall] = useState<Call | null>(null);
  const [incoming, setIncoming] = useState<Call | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Keep the latest fetchToken without re-creating the device when it changes.
  const fetchTokenRef = useRef(fetchToken);
  useEffect(() => {
    fetchTokenRef.current = fetchToken;
  }, [fetchToken]);

  // The listeners every call needs, incoming or outgoing.
  const track = useCallback((next: Call) => {
    next.on('accept', () => {
      setIncoming(null);
      setCall(next);
    });
    const end = () => {
      setIncoming((current) => (current === next ? null : current));
      setCall((current) => (current === next ? null : current));
    };
    next.on('disconnect', end);
    next.on('cancel', end);
    next.on('reject', end);
    // Failures of a call are raised on the call, not on the device.
    next.on('error', (callError) => setError(describe(callError)));
  }, []);

  const register = useCallback(async () => {
    setError(null);
    try {
      let device = deviceRef.current;
      if (!device || device.state === 'destroyed') {
        device = new Device(await fetchTokenRef.current(), { logLevel: 'warn' });
        deviceRef.current = device;

        const created = device;
        created.on('registering', () => setStatus('registering'));
        created.on('registered', () => {
          setStatus('registered');
          setIdentity(created.identity);
        });
        created.on('unregistered', () => setStatus('unregistered'));
        created.on('destroyed', () => setStatus('destroyed'));
        // Always listen for 'error': an unhandled one is thrown.
        created.on('error', (deviceError) => setError(describe(deviceError)));
        // Renew the token before it runs out; calls in progress continue.
        created.on('tokenWillExpire', () => {
          fetchTokenRef.current().then(
            (token) => created.updateToken(token),
            (tokenError: unknown) => setError(describe(tokenError)),
          );
        });
        created.on('incoming', (next) => {
          track(next);
          setIncoming(next);
        });
      }
      await device.register();
    } catch (registerError) {
      setError(describe(registerError));
    }
  }, [track]);

  const connect = useCallback(async (params: Record<string, string>) => {
    const device = deviceRef.current;
    if (!device) return;
    setError(null);
    try {
      // Rejects when the call cannot be set up; later failures arrive on the call.
      const next = await device.connect({ params });
      track(next);
      setCall(next);
    } catch (connectError) {
      setError(describe(connectError));
    }
  }, [track]);

  const accept = useCallback(() => incoming?.accept(), [incoming]);
  const reject = useCallback(() => {
    incoming?.reject();
    setIncoming(null);
  }, [incoming]);

  // Hang up and unregister when the component goes away.
  useEffect(() => () => {
    deviceRef.current?.destroy();
    deviceRef.current = null;
  }, []);

  return { status, identity, call, incoming, error, register, connect, accept, reject };
}
