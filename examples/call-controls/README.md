# 🔀 Call controls (hold, a second call, swap and consult)

One HTML page and one ES module ([`main.js`](main.js)) that use the SDK to:

- hold a call and resume it, and show the state the platform confirmed
- place a second call while the first is held
- answer a call that arrives during another one
- swap between two calls
- consult somebody during a call, then end the consultation and return to the first call
- show what the device supports, and why the rest is not available

[`controls.js`](controls.js) decides which buttons can be used and why the others cannot. [`outcome.js`](outcome.js) says in words what came of an action. Both are plain functions with tests beside them. The page renews its token with the quickstart's [`token-refresh.js`](../browser-quickstart/token-refresh.js).

## Run it

1. Start the [token server](../token-server) on port 3000. Placing calls needs `VOICEML_TWIML_APP_SID` there: the application it names decides what a call does. For this page, let it dial the `To` parameter.
2. Install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5176 in three tabs. Register them as `alice`, `bob` and `carol`.
4. In the `alice` tab, call `client:bob`, and answer in the `bob` tab.

Browsers only allow the microphone on `https://` pages and on `localhost`. Use headphones: three tabs on one computer hear each other.

## What you should see

| In the `alice` tab | Result |
| --- | --- |
| **Hold** on the call with `bob` | The call moves to *On hold* once the platform has accepted it, and `bob` no longer hears you. **Resume** brings it back |
| **Hold and call** with `client:carol` | `bob` moves to *On hold*, and the call with `carol` is the active one |
| **Swap to this call** on `bob` | `carol` is held and `bob` is active |
| Call `client:alice` from another tab during a call | The call appears under *Waiting*. **Answer** holds the active call first. **Decline** leaves it alone |
| **Consult** with `client:carol`, on the call with `bob` | `bob` is held while you talk to `carol`. **End it and resume the first call** hangs up on `carol` and returns to `bob` |
| **Complete the transfer** and **Three-way call** | Always disabled, with the reason beside them |

The line above the calls says what came of the last action: done, not supported, denied, refused or failed, with the reason. Block the microphone, or decline a call in the other tab, to see one.

## The code in brief

```js
const device = new Device(token, { allowIncomingWhileBusy: true });
device.on('error', (error) => console.error(error.code, error.message));

if (!device.capabilities.multiCall.supported) {
  console.log(device.capabilities.multiCall.reason);
}

const first = await device.connect({ params: { To: 'client:bob' } });
// Once it is open:
const result = await device.connectAdditional({ params: { To: 'client:carol' } });
if (result.status === 'unsupported') console.log(result.reason);
// Once that one is open too:
await device.swapCall(first);
```

A control resolves `{ status: 'ok' }` or `{ status: 'unsupported', reason }`. A refusal by the platform, or a request made at the wrong moment, rejects instead, so handle both.

## Limits

- **No transfer and no three-way call.** Completing a transfer is left to your application, and mixing three parties needs a platform bridge. `completeConsultTransfer()` and `startThreeWay()` resolve `unsupported` and change nothing.
- **One call is set up at a time.** A second call, a consultation or a waiting call has to wait until the call being set up is open.
- **`allowIncomingWhileBusy` is needed for waiting calls.** Without it, a call that arrives during another one is ignored on this device.
- **`call.accept()` ends the other calls, held ones included.** Use `device.answerWaiting()` whenever there is another call.
- **`call.hold(false)` does not hold the others.** With another call active, use `device.swapCall()`. This page disables **Resume** then.
- **A held call stays held when the active one ends.** That is also so when the second call is refused after it was placed, because the far end is busy or the microphone is blocked. Resume the held call yourself.

The page leaves out `handoffMedia()` and `handoffCall()`. See [Multi-call controls](../../docs/multi-call.md) for those and for the details of the rest.

## Test

```bash
node --test *.test.mjs
```
