import { ErrorCode, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import { tokenLifetimeLeft } from '../token.js';

const MAX_DENIALS = 3;

function isExpiry(code: number): boolean {
  return code === ErrorCode.AccessTokenExpired || code === ErrorCode.AccessTokenExpiredVoice;
}

/** Whether a token is past its expiry by the local clock, which may be wrong. */
function looksExpired(token: string): boolean {
  const left = tokenLifetimeLeft(token, Date.now());
  return left !== null && left <= 0;
}

// Retain the application's registration intent across credential failures.
// A new credential resets the budget; reconnecting a socket does not.
//
// The platform says whether a token is good. The local clock only saves a
// request that is known to fail: once the platform has taken the token while
// the clock held it good too, the clock can tell when it runs out. A machine
// whose clock is wrong is never kept from registering by it.
export class RegistrationPolicy {
  private denials = 0;
  private expired = false;
  private clockAgrees = false;

  get paused(): boolean {
    return this.expired || this.denials >= MAX_DENIALS;
  }

  /** Forgets everything: there is a new credential. */
  reset(): void {
    this.denials = 0;
    this.expired = false;
    this.clockAgrees = false;
  }

  /** Throws when there is no use in asking the platform again. */
  check(token: string): void {
    if (this.clockAgrees && looksExpired(token)) {
      this.expired = true;
    }
    if (this.expired) throw voiceMLError(ErrorCode.AccessTokenExpiredVoice);
    if (this.paused) throw voiceMLError(ErrorCode.Authorization);
  }

  /** The platform took the token. */
  accepted(token: string): void {
    this.denials = 0;
    this.clockAgrees = !looksExpired(token);
  }

  /**
   * The platform refused a registration. Answers the error to report: a
   * refusal that gives no reason is an expiry when the clock says so.
   */
  rejected(status: number, error: VoiceMLError, token: string): VoiceMLError {
    if (isExpiry(error.code)) {
      this.expired = true;
      return error;
    }
    if (status !== 401 && status !== 403 && status !== 407) {
      return error;
    }
    if (error.code === ErrorCode.Authorization && looksExpired(token)) {
      this.expired = true;
      return voiceMLError(ErrorCode.AccessTokenExpiredVoice, undefined, error);
    }

    this.denials++;
    return error;
  }
}
