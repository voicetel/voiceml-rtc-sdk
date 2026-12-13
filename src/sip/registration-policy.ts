import { ErrorCode, voiceMLError } from '../errors.js';
import { tokenLifetimeLeft } from '../token.js';

// Retain the application's registration intent across credential failures.
// A new credential resets the budget; reconnecting a socket does not.
export class RegistrationPolicy {
  private denials = 0;
  private expired = false;

  get paused(): boolean {
    return this.expired || this.denials >= 3;
  }

  reset(): void {
    this.denials = 0;
    this.expired = false;
  }

  check(token: string): void {
    const left = tokenLifetimeLeft(token, Date.now());
    if (this.expired || (left !== null && left <= 0)) {
      this.expired = true;
      throw voiceMLError(ErrorCode.AccessTokenExpiredVoice);
    }
    if (this.paused) throw voiceMLError(ErrorCode.Authorization);
  }

  rejected(status: number, code: number): void {
    if (code === ErrorCode.AccessTokenExpired || code === ErrorCode.AccessTokenExpiredVoice) {
      this.expired = true;
    } else if (status === 401 || status === 403 || status === 407) {
      this.denials++;
    }
  }
}
