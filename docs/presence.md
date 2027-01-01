# Busy lamps, voicemail waiting and presence

Three controls of a `Device` show the state of other people and of a mailbox without a call:

| Control | What it follows | Standard |
|---|---|---|
| `device.blf` | whether extensions are idle, ringing or busy: a busy lamp field | `dialog` event package, RFC 4235 |
| `device.voicemail` | whether voicemail waits for the device's own address, and how many messages | `message-summary`, RFC 3842 |
| `device.presence` | the status other users publish, and the signed-in user's own | `presence`, RFC 3856, RFC 3863 and the activities of RFC 4480 |

They are VoiceML additions: the Twilio Voice SDK has nothing like them, and `Device` and `Call` behave the same whether you use them or not. Nothing is subscribed or published until you ask.

A runnable page with lamps, a mailbox indicator and a status picker is [presence](../examples/presence).

```ts
await device.register();

device.blf.on('line', ({ target, state }) => lamp(target, state));
await device.blf.watch(['1001', '1002']);

device.voicemail.on('change', ({ waiting, newMessages }) => mailbox(waiting, newMessages));
await device.voicemail.watch();

device.presence.on('entry', ({ target, status, note }) => badge(target, status, note));
await device.presence.watch(['alice', 'bob']);
await device.presence.publish({ status: 'busy', note: 'In a workshop' });
```

## Before you start

**Register the device first.** The platform answers only a registered device and refuses any other with 403, which is final (see [Results](#results)). While a registration is being made, a subscription and a publication wait for its answer.

You need not wait for `register()` yourself, with one difference. A device without `sip.domain` registers on a name that follows from its token, and only the answer tells the domain's own name. Until then, name a target by its user or extension alone: `sip:1001@` with the domain's own name rejects with `InvalidArgumentError`. A watch made before the answer is the same watch after it, for `unwatch()`, for a second `watch()` and when it is asked for again.

Ask what is supported. A custom `Transport` without `subscriptions` reports `unsupported`, and nothing throws:

```ts
const { status } = device.blf.capabilities();        // 'supported' or 'unsupported', with a reason
const { watch, publish } = device.presence.capabilities();
```

**Targets** are extensions or user names, or full addresses, in the device's own domain. For any other domain `watch()` rejects with `InvalidArgumentError`, and then none of its targets is added. An address the platform does not let you watch is `refused`.

## Busy lamps

`watch(targets)` adds extensions; those watched already are kept. `unwatch(targets)` removes some, and `unwatch()` all. `device.blf.lines` is a map by target, as you gave it, of:

| Field | Meaning |
|---|---|
| `state` | `idle`, `ringing`, `busy`, or `unknown` until the platform has said and while there is no subscription. With several calls, busy wins over ringing |
| `direction` | `inbound` or `outbound`, of the newest call, when the platform says |
| `subscription` | `pending`, `active`, `terminated` (asked for again by itself) or `refused` |
| `updatedAt` | when the entry last changed, in milliseconds |

Show `unknown` as unknown, not as idle.

## Voicemail waiting

`watch()` follows the device's own address. `device.voicemail.state` is null until the platform has said, and then:

| Field | Meaning |
|---|---|
| `waiting` | whether messages wait |
| `newMessages`, `oldMessages` | how many voice messages, when the platform gives counts |
| `newUrgent`, `oldUrgent` | how many of those are urgent, when given |
| `subscription`, `updatedAt` | as above |

When the platform refuses the watch before it has said anything, `change` is raised with `waiting: false` and `subscription: 'refused'`, and `state` stays null: nothing is known of the messages. Call `watch()` to try once more.

The state is kept while the subscription is made again. A device that takes a token for another user forgets it: `change` is raised with `waiting: false`, `state` is null, and the new user's address is watched.

## Presence

`watch`, `unwatch` and `entries` work as for lamps. An entry has a `status` and, when its user gave one, a `note`:

| Status | When |
|---|---|
| `available`, `away`, `busy`, `dnd` | the user, or one of their devices, published it. The strongest of several wins: `dnd`, `busy`, `away`, `available` |
| `offline` | a publication says so |
| `unknown` | nobody has published for the user, or there is no subscription |

**Presence shows only what clients publish.** The platform does not derive online or offline from registration, so a colleague whose application never publishes is `unknown`, also while their phone is registered and rings.

`publish({ status, note })` publishes the signed-in user's own status in place of the one before; `device.presence.published` is what is published now, or null. `unknown` cannot be published, and a note has at most 256 characters. The status is removed by `unpublish()`, by `device.unregister()` and by `device.destroy()`, and it does not pass to another user when the token changes. After `unregister()` and `register()`, publish again.

- **A published status does not change how calls are delivered.** A user who published `dnd` still gets calls.
- `dnd` goes out as busy with an element of VoiceML's own beside it, because the standard activities have no do-not-disturb. Other software shows busy.
- If the page closes before the removal is sent, the status stays until it expires, up to an hour.
- The SDK keeps the status at the platform. A refresh, or a publication made again after a reconnect or a new token, that fails is tried again, after 2 seconds, doubling to 5 minutes, ten times in a row. After that, or after 403 or 404, which are final, it is given up: `device.presence.published` is null, a warning is logged, and the platform lets the status expire. Call `publish()` to publish again; a reconnect or a new token also tries once more.
- A platform that takes no publications from clients refuses them: `publish()` resolves with `failed`, and `published` stays null.

**Notes and names are plain text written by somebody else.** Put them on the page as text (`textContent`), never as HTML. The SDK gives a note as one line of at most 256 characters, and does not escape it.

## Results

Each control resolves with a result; it rejects only for an argument that is wrong.

| `status` | Meaning |
|---|---|
| `ok` | asked for. The platform's answer follows as the entry's `subscription`; for `publish()`, the platform took it |
| `unsupported` | the transport cannot do it |
| `refused` | over the cap below; nothing was added |
| `failed` | the platform refused the publication, there is no connection, or the device is destroyed. `reason` says which |

A subscription that ends is asked for again by itself, after 2 seconds, doubling to 5 minutes, or later when the platform says so. The wait starts over at 2 seconds once the subscription has stayed active for a minute, or for as long as its last wait when that was longer. After 403 or 404, or when the platform ends it with the reason `rejected`, `noresource` or `invariant`, it is `refused` and not asked for again: call `watch()` with the target to try once more.

A notification that cannot be read, or is over 64 KB, changes nothing and is logged once as a warning.

## Limits

- **Each address and each control is a subscription of its own.** There are no lists on the platform: 30 lamps are 30 subscriptions, each refreshed within the hour.
- `maxSubscriptions`, a `Device` option that `updateOptions()` can change, caps them across the three controls: 50 unless you say otherwise. Over it, `watch()` is `refused`, and no other watch is dropped for it.
- A target refused for good (see [Results](#results)) does not count against `maxSubscriptions`. The manager keeps at most `maxSubscriptions` refused targets per control, forgetting the one that has been refused longest first; `lines` and `entries` keep showing a refused target until you `watch()` it again or `unwatch()` it. Watching it again raises `pending` and asks the platform once more, whether the manager still holds its refusal or not. `unwatch()` removes it.
- The platform has limits too, for each user at one network address: 150 requests in 10 seconds, and 200 new subscriptions in an hour. Over them it answers 403, which is final here. A page that is reloaded subscribes anew, so watch what is on the screen rather than a whole directory.
- Subscriptions last an hour at most and are refreshed before that.

## Reconnects and tokens

- When the signalling connection is replaced, the device registers again, and then its subscriptions and its publication are made again. Lamps and entries keep their last state meanwhile, so for as long as the connection is down they can be out of date.
- `updateToken()` for the same user makes them again with the new token. No event is raised unless a state differs.
- With a token for another user, subscriptions are made again as that user. When that user is in another domain, lamps and entries of the old domain become `refused`: once the device is registered, call `watch()` for those you want in the new one, or `unwatch()` to remove them.
- A page in the back/forward cache holds no subscriptions; they are made again when it is shown.

## Custom transports

`Transport.subscriptions` carries `subscribe(request, handlers)` and `publish(request)`, and the capability flags `subscriptions` and `publish` declare them. A transport whose domain can get another name when it registers also gives `domain`, a name that stays, and `ready()`, which resolves once the address is known. See [the transport seam](api-reference.md#pluggable-transport-seam).
