# Ringing sounds

The SDK plays a ringtone for an incoming call, a sound when a call that was
placed is connected, one when a call ends, and a tone for each digit sent, as
's does. The README says when, and how to turn each one off or replace
it.

**It plays no ringing for a call that is placed.** Neither does 's SDK:
the platform sends that audio, or the application plays it, as below.

Sounds an application needs can be generated, so no audio files are required:

```js
// Plays frequencies (Hz) for `on` seconds, then silence for `off`, until the
// returned function is called. It can be called more than once.
function playTone(frequencies, on, off) {
  const context = new AudioContext();
  const buffer = context.createBuffer(1, context.sampleRate * (on + off), context.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < context.sampleRate * on; i++) {
    for (const frequency of frequencies) {
      samples[i] += 0.1 * Math.sin((2 * Math.PI * frequency * i) / context.sampleRate);
    }
  }
  const source = new AudioBufferSourceNode(context, { buffer, loop: true });
  source.connect(context.destination);
  source.start();

  return () => {
    if (context.state !== 'closed') {
      void context.close();
    }
  };
}
```

## Outgoing calls

`ringing` says whether the network sends audio before the answer. The SDK
plays that audio, which can be the far side's own ringing or an announcement,
so play a tone only when there is none. The event can come more than once.

```js
function ringOut(call) {
  let stop;
  let networkAudio = false;

  call.on('ringing', (hasEarlyMedia) => {
    networkAudio ||= hasEarlyMedia;
    if (networkAudio) {
      stop?.();
    } else {
      stop ??= playTone([440, 480], 2, 4); // ringing as heard in North America
    }
  });
  for (const event of ['accept', 'disconnect']) {
    call.on(event, () => stop?.());
  }
}

ringOut(await device.connect({ params: { To: '+18005551234' } }));
```

## Incoming calls in a web page or on the desktop

The SDK rings. For a sound of your own, give its URL as `sounds.incoming`. To
ring in another way, such as by a rule of your own, turn the SDK's off:

```js
device.audio?.incoming(false);

device.on('incoming', (call) => {
  const stop = playTone([600, 800], 1, 2);
  for (const event of ['accept', 'cancel', 'reject', 'disconnect']) {
    call.on(event, stop);
  }
  // `accept` comes once the audio is connected. Stop the tone on the click:
  //   answer:  stop(); call.accept();
  //   ignore:  stop(); call.ignore();   (`ignore()` raises no event)
});
```

A browser keeps a page silent until the user has clicked or typed in it. A
page that has not been used since it was loaded does not ring, so show the
call as well, with a notification if the page can be in the background.

## Incoming calls on Android and iOS

**Turn the SDK's ringtone off** as soon as the device is made, and play none
from the page. The system rings, also before an application that a push woke
has started the SDK:

```js
device.audio?.incoming(false);
```


- **Android**: a `CallStyle` notification on a channel that has the default
  ringtone, with `FLAG_INSISTENT` so that it repeats. Post it once for each
  call. The push and the `incoming` event announce the same call, and an
  update of the notification can silence it.
- **iOS**: CallKit. A push for a call has to be reported to CallKit at once.
  Leave `ringtoneSound` unset, or be sure that the file is in the app.

End the system's ringing on `accept`, `cancel`, `reject`, `disconnect`,
`callEndedPush` and `wakeTimeout`, and after `ignore()` and
`declinePushCall()`. See [Push wake and incoming calls](push.md).
