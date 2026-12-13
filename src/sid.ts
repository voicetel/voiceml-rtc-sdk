// Identifiers the SDK mints for what it sends, so that the platform and
// the application can name it back.

// voiceEventSid makes the identifier of a message sent during a call: "UT"
// and 32 hex digits, the shape 's have.
export function voiceEventSid(): string {
  return `UT${hex(16)}`;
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
