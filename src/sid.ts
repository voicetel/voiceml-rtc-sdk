// Identifiers the SDK mints for what it sends, so that the platform and
// the application can name it back.

// voiceEventSid makes the identifier of a message sent during a call: "KX"
// and 32 hex digits, the shape 's REST resources and SDK events share
// (live capture 2026-12-14, platform task 489).
export function voiceEventSid(): string {
  return `KX${hex(16)}`;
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
