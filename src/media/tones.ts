// The SDK's own sounds, made here: no file to load, and no network needed.

/** A part of a sound: these frequencies at once, or silence, for so many seconds. */
export interface Tone {
  readonly frequencies: readonly number[];
  readonly seconds: number;
}

const RATE = 8000;
const FADE_S = 0.01;
const LOUDNESS = 0.4;

/** The tones one after another, as a WAV in a `data:` URL: 16 bits, mono. */
export function wavUrl(tones: readonly Tone[]): string {
  const samples = tones.flatMap(samplesOf);
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const writeText = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  };

  writeText(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true); // bytes a second
  view.setUint16(32, 2, true); // bytes a frame
  view.setUint16(34, 16, true); // bits a sample
  writeText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, Math.round(sample * 0x7fff), true));

  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

/**
 * The tones one after another, as audio a context plays: mono, at the rate
 * they are made, which the context resamples on the way out.
 */
export function toneBuffer(context: BaseAudioContext, tones: readonly Tone[]): AudioBuffer {
  const samples = tones.flatMap(samplesOf);
  const buffer = context.createBuffer(1, samples.length, RATE);
  buffer.copyToChannel(Float32Array.from(samples), 0);
  return buffer;
}

// Faded in and out: a tone that starts or stops at once clicks.
function samplesOf({ frequencies, seconds }: Tone): number[] {
  const count = Math.round(seconds * RATE);
  return Array.from({ length: count }, (_, index) => {
    const fade = Math.min(1, index / (FADE_S * RATE), (count - index) / (FADE_S * RATE));
    const sum = frequencies.reduce((total, frequency) => total + Math.sin((2 * Math.PI * frequency * index) / RATE), 0);
    return (sum / Math.max(1, frequencies.length)) * LOUDNESS * fade;
  });
}
