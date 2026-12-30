# Text messages

`device.messages` receives and sends text messages at the device's own address: SMS that reach its extension, and messages between extensions. It is a VoiceML extension, separate from `call.sendMessage()`, which carries an application's data inside a call.

A runnable version is [text-messages](../examples/text-messages); in-call application messages are shown in [call-video-and-messages](../examples/call-video-and-messages).

```ts
device.messages.setHandler(async (message) => {
  await store.add(message); // keyed by message.from and message.id
  show(message.sender, message.text);
});
device.messages.on('receipt', ({ id, status }) => store.update(id, status));

await device.register();
```

## Receiving

The platform stores a text until a device takes it, and lets go of it when one does. So a text counts as taken only when your handler returns, or its promise resolves:

| The handler | The platform |
|---|---|
| returns or resolves | considers the text delivered to this device |
| throws, rejects, or takes longer than 4 seconds | keeps the text and delivers it again after a later registration |
| is not set | refuses the text, so the platform keeps it for another device or a later registration |

**Save the text before the handler returns.** Afterwards nothing else may have a copy.

`TextMessage` carries `id`, `from`, `sender`, `text`, `media`, `sentAt` (when the sender said) and `wantsReadReceipt`. `markRead()` sends a `read` receipt only when `wantsReadReceipt` is true, and later calls for the same message do nothing.

- Set the handler before `device.register()`: stored texts arrive with the registration.
- A text can be delivered more than once, to several devices or after a reload. The SDK gives the same text to the handler once per page. Across reloads, compare `from` and `id` with your own store. A text without its own CPIM `Message-ID` (a bare text MESSAGE) gets an `id` made from that request's `CSeq:Call-ID`, so a redelivery in a new SIP request cannot be recognised by `from` and `id`.
- Reply to `message.from` as it is. For an SMS that address leads back to the person who sent it; `message.sender` is their phone number.
- `message.media` lists the media the text links to.

A handler makes this device one that takes texts. If the page cannot show them, do not set one.

## Sending

```ts
const { id } = await device.messages.send('+16315550104', 'On my way');
```

`to` is an extension, a phone number, or a SIP address. Texts between extensions stay within one SIP domain. The device must be registered. The promise resolves with `{ id, to }` when the platform took the text. That means **sent**, not delivered. `SendTextOptions` accepts a retry `id` and `media` links (`{ sid, type }[]`).

It rejects when the platform refused the text, when the signalling connection was lost while it was being sent (`TemporarilyUnavailable`, 31480), and when no answer came within 15 seconds (`SignalingConnectionError`, 53000). In the last two cases the text may have gone out: send it again with `{ id }` set to an ID of your own that you used the first time, so that the recipient's application can tell it is the same one.

## Receipts

| Status | When |
|---|---|
| sent | `send()` resolved |
| `delivered` | the recipient's application took the text |
| `read` | the recipient opened it |
| `failed` | the recipient's side reported that it could not be delivered |

Receipts come from the recipient's application, by the `receipt` event as `{ id, from, status }`. Applications that send none, and phones reached by SMS, leave a text at sent: do not show it as delivered. Receipts can arrive in any order. Never replace `read` with `delivered`, or either of them with `failed`.

For the texts you receive, the SDK sends `delivered` itself, once your handler has taken the text and if the sender asked. Say that a text was read with `device.messages.markRead(message)`; a message loaded from your store will do. A receipt that cannot be sent waits for the next registration, as long as the page lives.

At most 100 receipts wait. A receipt of the identity that is signed in keeps the promise above: when the queue is full, the oldest receipt of a former identity makes room for it. Anything the queue cannot hold is dropped, said at debug level, and never held against a later registration.

Receipts that arrive while no handler is set are refused with everything else and stay with the platform.

## Custom transports

`device.messages.isSupported` is false for a transport without `texting` (see `TransportTexting`). `send()` and `setHandler(nonNullHandler)` then fail with `NotSupportedError`; `setHandler(null)` is a silent no-op on such a transport.

With the log level at `trace`, the SDK logs whole SIP messages, the text of messages included.
