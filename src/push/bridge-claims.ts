// One-shot Client Call Notification bridge claims. Values stay out of public
// normalized notifications and logs, and never move to another principal.

import { decodeToken } from '../token.js';
import { bridgeTokenFromPayload } from './wake-controller.js';
import type { PushIncomingCallNotification } from './types.js';

export interface BridgeClaim {
  readonly token: string;
  readonly account: string;
  readonly identity: string;
}

function claimPrincipal(accessToken: string, currentIdentity?: string): { account: string; identity: string } | undefined {
  const claims = decodeToken(accessToken);
  const account = claims?.sub;
  const identity = currentIdentity ?? claims?.grants?.identity;
  return account && identity ? { account, identity } : undefined;
}

function validClaimTarget(payload: Record<string, unknown>, identity: string): boolean {
  const target = payload.twi_to;
  if (target === undefined) return true;
  if (typeof target !== 'string') return false;
  return !target.trim() || target.trim().replace(/^client:/, '') === identity;
}

/** Validates the bridge capability against the principal currently in use. */
export function captureBridgeClaim(
  payload: unknown,
  accessToken: string,
  currentIdentity?: string,
): BridgeClaim | undefined {
  const token = bridgeTokenFromPayload(payload);
  if (!token || !payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const principal = claimPrincipal(accessToken, currentIdentity);
  if (!principal || !validClaimTarget(payload as Record<string, unknown>, principal.identity)) return undefined;
  return { token, ...principal };
}

/** A bounded, deduplicating FIFO of claims not yet sent. */
export class BridgeClaimQueue {
  private claims: Array<BridgeClaim & { wake: PushIncomingCallNotification }> = [];
  /** One-shot memory for this Device's lifetime; pending work alone is capped. */
  private consumed = new Set<string>();

  get size(): number {
    return this.claims.length;
  }

  /** Pending and consumed claims are both suppressed on notification redelivery. */
  has(token: string): boolean {
    return this.consumed.has(token) || this.claims.some((claim) => claim.token === token);
  }

  add(claim: BridgeClaim, wake: PushIncomingCallNotification): void {
    if (this.consumed.has(claim.token)) return;
    const existing = this.claims.find((pending) => pending.token === claim.token);
    if (existing) {
      // The controller can replace a notification while merging metadata; the
      // queue follows that exact object so a later timeout still removes it.
      existing.wake = wake;
    } else {
      this.claims.push({ ...claim, wake });
    }
    if (this.claims.length > 16) this.claims.shift();
  }

  /** Keep only claims belonging to the token/identity now being adopted. */
  retain(accessToken: string, identity?: string): void {
    const account = decodeToken(accessToken)?.sub;
    this.claims = this.claims.filter((claim) => claim.account === account && claim.identity === identity);
  }

  /** Drop exactly an anonymous wake, or every token merged into one Call-ID. */
  dropWake(wake: PushIncomingCallNotification): void {
    if (wake.callId) {
      this.dropCall(wake.callId);
    } else {
      this.claims = this.claims.filter((claim) => claim.wake !== wake);
    }
  }

  /** Ended, declined or delivered calls leave no claim to redeem later. */
  dropCall(callId: string | undefined): void {
    if (callId) this.claims = this.claims.filter((claim) => claim.wake.callId !== callId);
  }

  /** Consume the first claim that still belongs to this principal. */
  take(accessToken: string, identity?: string): string | undefined {
    const account = decodeToken(accessToken)?.sub;
    while (this.claims.length > 0) {
      const claim = this.claims.shift()!;
      if (claim.account === account && claim.identity === identity) {
        this.consumed.add(claim.token);
        return claim.token;
      }
    }
    return undefined;
  }

  /** Unregister discards work not sent, but consumed claims cannot replay. */
  discardPending(): void {
    this.claims = [];
  }

  clear(): void {
    this.claims = [];
    this.consumed.clear();
  }
}
