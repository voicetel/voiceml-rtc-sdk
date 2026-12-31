// A transport whose event subscriptions are in memory: the tests of the
// surfaces say what the platform answered.

import type {
  TransportPublication,
  TransportPublishRequest,
  TransportSubscribeRequest,
  TransportSubscription,
  TransportSubscriptionHandlers,
} from '../../src/transport.js';
import { FakeTransport } from '../helpers/fake-transport.js';

export const DOMAIN = 'client.vml.voice.tel';
export const address = (user: string): string => `sip:${user}@${DOMAIN}`;

type State = Parameters<TransportSubscriptionHandlers['onState']>;

export class EventTransport extends FakeTransport {
  capabilities = { subscriptions: true, publish: true };
  texting = { address: address('alice') as string | undefined, ready: true, receiver: undefined, send: async () => undefined };
  readonly made: Array<{ request: TransportSubscribeRequest; handlers: TransportSubscriptionHandlers; closed: boolean }> = [];
  readonly published: string[] = [];
  readonly publishRequests: TransportPublishRequest[] = [];
  unpublished = 0;
  publishError: unknown;
  /** Whether the transport keeps the publication at the platform. */
  live = true;
  /** What the platform does while subscribe() is still running. */
  atOnce: ((handlers: TransportSubscriptionHandlers) => void) | undefined;

  subscriptions = {
    subscribe: (request: TransportSubscribeRequest, handlers: TransportSubscriptionHandlers): TransportSubscription => {
      const made = { request, handlers, closed: false };
      this.made.push(made);
      this.atOnce?.(handlers);
      return { target: request.target, event: request.event, close: async () => { made.closed = true; } };
    },
    publish: async (request: TransportPublishRequest): Promise<TransportPublication> => {
      const take = async (body: string): Promise<void> => {
        if (this.publishError !== undefined) {
          throw this.publishError;
        }
        this.published.push(body);
      };
      await take(request.body);
      this.publishRequests.push(request);
      const live = (): boolean => this.live;
      return { get live() { return live(); }, update: take, close: async () => { this.unpublished += 1; } };
    },
  };

  private latest(user: string) {
    const found = this.made.filter(({ request }) => request.target === address(user)).at(-1);
    if (!found) {
      throw new Error(`No subscription for ${user}`);
    }
    return found;
  }

  notify(user: string, body: string, initial = false): void {
    const { request, handlers } = this.latest(user);
    const notification = { body, contentType: request.accept[0] };
    handlers.onNotify(initial ? { ...notification, initial } : notification);
  }

  state(user: string, ...state: State): void {
    this.latest(user).handlers.onState(...state);
  }
}
