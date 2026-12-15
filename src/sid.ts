// Identifiers the SDK mints for what it sends, so that the platform and
// the application can name it back.

// voiceEventSid makes the identifier of a message sent during a call: "KX"
// and 32 hex digits, the shape 's REST resources and SDK events share
// (live capture 2026-12-14, platform task 489).
export function voiceEventSid(): string {
  return `KX${hex(16)}`;
}

// outboundConnectionId makes the client-minted temporary identifier 
// uses before a call has its CA CallSid: TJS plus a dashed, version-4 UUID.
export function outboundConnectionId(): string {
  const uuid = hex(16).split('');
  uuid[12] = '4';
  uuid[16] = ((Number.parseInt(uuid[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = uuid.join('');
  return `TJS${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function hex(bytes: number): string {
  const value = new Uint8Array(bytes);

  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(value);
  } else {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = Math.floor(Math.random() * 256);
    }
  }

  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
