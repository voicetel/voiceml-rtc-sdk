// The runner the two lanes share: it runs a generated sequence of
// instructions, applies every instruction to the real SDK and to the
// executable model, and requires the two to agree — device and call states,
// the exact event streams, promise outcomes, thrown errors, and the
// transport's side effects. A mismatch names the step and the instruction.

import type { Call } from '../../src/call';
import { InvalidArgumentError, InvalidStateError, isVoiceMLError } from '../../src/errors';
import type { DeviceModel, PromiseOutcome, Step, TokenId } from './model.js';
import { freshModel, randomLength } from './model.js';
import type { Rng } from './random.js';

/** A rig: the SDK objects one sequence is run against. */
export interface Rig {
  device: import('../../src/device.js').Device;
}

/** What one lane must provide, to apply and observe the SDK. */
export interface Driver<R extends Rig> {
  /** A fresh rig, with every device event being recorded. */
  make(allowBusy: boolean): R;
  /** The token string an id stands for. */
  tokenOf(id: TokenId): string;
  /** Lets asynchronous completions land before the next observation. */
  flush(): Promise<void>;
  /** The device events recorded so far, in order. */
  deviceEvents(rig: R): string[];
  /** The events of the call with this model id, recorded so far. */
  callEvents(rig: R, id: number): string[];
  /** The public Call for a model id the SDK has exposed. */
  callFor(rig: R, id: number): Call | undefined;
  /** Attach the recorder to a call the SDK just exposed. */
  trackCall(rig: R, call: Call, id: number): void;
  /** Read the SDK's observable state. */
  state(rig: R): string;
  busy(rig: R): boolean;
  token(rig: R): string;
  calls(rig: R): Call[];
  /** Per-lane checks of the transport's side effects. */
  assertExtras(rig: R, model: DeviceModel): void;
  dispose(rig: R): void;
}

/**
 * One generated step. An instruction may stand for several model steps — a
 * wire can complete several transitions by itself (the fake registrar rings
 * and answers a connect() on its own) — but it is one application of the SDK.
 */
export interface Instruction<R extends Rig> {
  /** A name for failure messages. */
  label: string;
  /** Applies to the SDK; returns the promise a method made, or null. */
  apply(rig: R): Promise<unknown> | null;
  /** The predicted effects, as one or more model steps. */
  predict(model: DeviceModel): Step[];
}

type Settled = { kind: 'resolve'; value: unknown } | { kind: 'reject'; error: unknown };

type Resolved = Extract<Settled, { kind: 'resolve' }>;
type Rejected = Extract<Settled, { kind: 'reject' }>;

function classify(error: unknown): string {
  if (error instanceof InvalidStateError) {
    return 'invalid-state';
  }
  if (error instanceof InvalidArgumentError) {
    return 'invalid-argument';
  }
  if (isVoiceMLError(error)) {
    return `error:${error.code}`;
  }

  return `other:${error instanceof Error ? error.message : String(error)}`;
}

/** Matches the calls the model added to the ones the SDK just exposed. */
function trackNewCalls<R extends Rig>(driver: Driver<R>, rig: R, predictions: Step[], problems: string[]): void {
  for (const prediction of predictions) {
    for (const call of prediction.model.calls) {
      if (driver.callFor(rig, call.id)) {
        continue;
      }
      const position = prediction.model.calls.indexOf(call);
      const exposed = driver.calls(rig)[position];
      if (!exposed) {
        problems.push(`call ${call.id}: the SDK has no call at position ${position}`);
        continue;
      }
      driver.trackCall(rig, exposed, call.id);
    }
  }
}

/** How the call of a resolved promise must match the prediction. */
function checkResolved<R extends Rig>(driver: Driver<R>, rig: R, settled: Resolved, outcome: PromiseOutcome, problems: string[]): void {
  if (outcome.kind !== 'resolve') {
    problems.push(`promise: expected a rejection, got a resolution`);

    return;
  }
  if (outcome.callId !== undefined && settled.value !== driver.callFor(rig, outcome.callId)) {
    problems.push(`promise: resolved with a call that is not the model's call ${outcome.callId}`);
  }
}

/** How a rejected promise must match the prediction. */
function checkRejected(settled: Rejected, outcome: PromiseOutcome, problems: string[]): void {
  if (outcome.kind === 'resolve') {
    problems.push(`promise: expected a resolution, got ${classify(settled.error)}`);

    return;
  }
  if (outcome.invalid) {
    if (classify(settled.error) !== 'invalid-state') {
      problems.push(`promise: expected InvalidStateError, got ${classify(settled.error)}`);
    }

    return;
  }
  if (!isVoiceMLError(settled.error) || settled.error.code !== outcome.code) {
    problems.push(`promise: expected error:${outcome.code}, got ${classify(settled.error)}`);
  }
}

/** What the instruction's methods threw or returned, against the prediction. */
async function checkPromise<R extends Rig>(
  driver: Driver<R>,
  rig: R,
  settledPromise: Promise<Settled> | null,
  promiseOutcome: PromiseOutcome | null,
  problems: string[],
): Promise<void> {
  if (!settledPromise) {
    if (promiseOutcome) {
      problems.push(`promise: expected ${JSON.stringify(promiseOutcome)}, but the method returned none`);
    }

    return;
  }

  const settled = await settledPromise;
  if (!promiseOutcome) {
    problems.push(`promise: expected none, but the method returned one (${settled.kind})`);

    return;
  }
  if (settled.kind === 'resolve') {
    checkResolved(driver, rig, settled, promiseOutcome, problems);
  } else {
    checkRejected(settled, promiseOutcome, problems);
  }
}

/** The composed steps pass through states the wire leaves at once, so only the last one is observed. */
function checkFinalState<R extends Rig>(driver: Driver<R>, rig: R, finalPrediction: Step, problems: string[]): void {
  if (driver.state(rig) !== finalPrediction.model.state) {
    problems.push(`state: expected ${finalPrediction.model.state}, got ${driver.state(rig)}`);
  }
  const expectedBusy = finalPrediction.model.calls.some((call) => call.status !== 'pending');
  if (driver.busy(rig) !== expectedBusy) {
    problems.push(`busy: expected ${expectedBusy}, got ${driver.busy(rig)}`);
  }
  if (driver.token(rig) !== driver.tokenOf(finalPrediction.model.token)) {
    problems.push(`token: expected ${driver.tokenOf(finalPrediction.model.token)}, got ${driver.token(rig)}`);
  }
  const calls = driver.calls(rig);
  if (calls.length !== finalPrediction.model.calls.length) {
    problems.push(`calls: expected ${finalPrediction.model.calls.length}, got ${calls.length}`);

    return;
  }
  for (let position = 0; position < calls.length; position += 1) {
    const actual = calls[position];
    const expected = finalPrediction.model.calls[position];
    const sameCall = driver.callFor(rig, expected.id) === actual;
    if (!sameCall || actual.status() !== expected.status || actual.direction !== expected.direction) {
      problems.push(
        `call ${expected.id} at ${position}: expected ${expected.direction} ${expected.status}, got ${actual.direction} ${actual.status()}`,
      );
    }
  }
}

/** Applies an instruction, catching its synchronous throw and settling its promise. */
function applyAndAttach<R extends Rig>(
  instruction: Instruction<R>,
  rig: R,
): { thrown: string | undefined; settledPromise: Promise<Settled> | null } {
  let thrown: string | undefined;
  let settledPromise: Promise<Settled> | null = null;
  try {
    const pending = instruction.apply(rig);
    // Attach at once: a rejection must not be unhandled during the flush.
    settledPromise = pending
      ? pending.then(
          (value) => ({ kind: 'resolve', value }),
          (error) => ({ kind: 'reject', error }),
        )
      : null;
  } catch (error) {
    thrown = classify(error);
  }

  return { thrown, settledPromise };
}

function accumulateDeviceEvents(predictions: Step[], deviceExpected: string[]): void {
  deviceExpected.push(...predictions.flatMap((prediction) => prediction.device));
}

function accumulateCallEvents(predictions: Step[], callExpected: Map<number, string[]>): void {
  for (const prediction of predictions) {
    for (const [id, events] of Object.entries(prediction.callEvents)) {
      const key = Number(id);
      const stream = callExpected.get(key) ?? [];
      stream.push(...events);
      callExpected.set(key, stream);
    }
  }
}

/** The recorded streams must equal the predicted streams, exactly. */
function compareStreams<R extends Rig>(
  driver: Driver<R>,
  rig: R,
  deviceExpected: string[],
  callExpected: Map<number, string[]>,
  problems: string[],
): void {
  const recordedDevice = driver.deviceEvents(rig);
  if (JSON.stringify(recordedDevice) !== JSON.stringify(deviceExpected)) {
    problems.push(`device events: expected ${JSON.stringify(deviceExpected)}, got ${JSON.stringify(recordedDevice)}`);
  }
  for (const [id, stream] of callExpected) {
    const recorded = driver.callEvents(rig, id);
    if (JSON.stringify(recorded) !== JSON.stringify(stream)) {
      problems.push(`call ${id} events: expected ${JSON.stringify(stream)}, got ${JSON.stringify(recorded)}`);
    }
  }
}

/** The lane's own checks of the transport's side effects. */
function checkExtras<R extends Rig>(driver: Driver<R>, rig: R, finalModel: DeviceModel, problems: string[]): void {
  try {
    driver.assertExtras(rig, finalModel);
  } catch (error) {
    problems.push(`extras: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One generated sequence, checked step by step against the SDK. */
export async function runSequence<R extends Rig>(
  driver: Driver<R>,
  rng: Rng,
  allowBusy: boolean,
  instructionsOfSequence: (length: number, allowBusy: boolean) => Instruction<R>[],
): Promise<void> {
  const instructions = instructionsOfSequence(randomLength(rng), allowBusy);
  const rig = driver.make(allowBusy);
  let model = freshModel(allowBusy);
  const deviceExpected: string[] = [];
  const callExpected = new Map<number, string[]>();

  try {
    for (let index = 0; index < instructions.length; index += 1) {
      const instruction = instructions[index];
      const predictions = instruction.predict(model);
      const problems: string[] = [];

      const { thrown, settledPromise } = applyAndAttach(instruction, rig);
      await driver.flush();

      trackNewCalls(driver, rig, predictions, problems);

      const throwOutcome = predictions.find((prediction) => prediction.outcome.throw)?.outcome.throw ?? null;
      if ((thrown ?? null) !== throwOutcome) {
        problems.push(`throw: expected ${JSON.stringify(throwOutcome)}, got ${JSON.stringify(thrown ?? null)}`);
      }

      const promiseOutcome = predictions.find((prediction) => prediction.outcome.promise)?.outcome.promise ?? null;
      await checkPromise(driver, rig, settledPromise, promiseOutcome, problems);

      checkFinalState(driver, rig, predictions[predictions.length - 1], problems);

      accumulateDeviceEvents(predictions, deviceExpected);
      accumulateCallEvents(predictions, callExpected);
      compareStreams(driver, rig, deviceExpected, callExpected, problems);

      checkExtras(driver, rig, predictions[predictions.length - 1].model, problems);

      if (problems.length > 0) {
        throw new Error(`step ${index} (${instruction.label}):\n${problems.map((line) => `  - ${line}`).join('\n')}`);
      }

      model = predictions[predictions.length - 1].model;
    }
  } finally {
    driver.dispose(rig);
  }
}
