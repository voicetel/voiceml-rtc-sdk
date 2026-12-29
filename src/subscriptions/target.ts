// The address a watch or a publication names: a user part, or a full
// address, in the device's own domain. One rule for the subscription
// manager and for the SIP transport, so both refuse the same targets.

import { InvalidArgumentError } from '../errors.js';
import type { TransportEventPackage } from '../transport.js';

/** A user part as the registrar's identities and extension numbers are written: up to 121 of these. */
const USER_PART = /^[A-Za-z0-9._+~-]{1,121}$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** What would end the user part, the address or the header early. */
const FOREIGN = /[\s"<>,;:?\\/\p{Cc}]/u;

/** An address split into its parts. */
export interface TargetAddress {
  readonly user: string;
  readonly domain: string;
  /** The whole address, `sip:user@domain`. */
  readonly address: string;
}

function validHost(domain: string): boolean {
  return domain.length <= 253 && domain.split('.').every((label) => HOST_LABEL.test(label));
}

/** Splits `sip:user@domain` into its parts. Undefined for anything else. */
export function splitAddress(address: string | undefined): TargetAddress | undefined {
  if (typeof address !== 'string') {
    return undefined;
  }
  const match = /^sips?:([^@;?>\s]+)@([^@;?>\s]+)$/i.exec(address.trim());
  if (!match) {
    return undefined;
  }
  const user = match[1];
  const domain = match[2].toLowerCase();
  if (!USER_PART.test(user) || !validHost(domain)) {
    return undefined;
  }
  return { user, domain, address: `sip:${user}@${domain}` };
}

function refused(target: unknown): never {
  const shown = typeof target === 'string' ? JSON.stringify(target) : String(target);
  throw new InvalidArgumentError(`Not an address in the device's own domain: ${shown}`);
}

/**
 * Normalizes a target to an address in the device's own domain. A bare user
 * part is completed with that domain; an address that names the domain is
 * kept; an address in another domain, or one that is no address at all, is
 * refused. `alias` is another name of the same domain, when it has one.
 */
export function resolveTarget(target: string, ownAddress: TargetAddress | string | undefined, alias?: string): TargetAddress {
  const { user, named } = partsOf(target);
  const own = typeof ownAddress === 'string' || ownAddress === undefined ? splitAddress(ownAddress) : ownAddress;
  if (!own) {
    throw new InvalidArgumentError('The device has no address yet, so a target cannot be placed in its domain.');
  }
  const given = (named ?? '').toLowerCase().replace(/\.$/, '');
  if (given !== '' && given !== own.domain && given !== alias) {
    refused(target);
  }
  return { user, domain: own.domain, address: `sip:${user}@${own.domain}` };
}

/** The user part of a target and the domain it names, when it names one. */
function partsOf(target: string): { user: string; named: string | undefined } {
  if (typeof target !== 'string') {
    refused(target);
  }
  const text = target.trim().replace(/^sips?:/i, '');
  const parts = text.split('@');
  const [user, named] = parts;
  if (FOREIGN.test(text) || parts.length > 2 || user === undefined || named === '' || !USER_PART.test(user)) {
    refused(target);
  }
  return { user, named };
}

/** The normalized address of a target, `sip:user@domain`. */
export function normalizeTarget(target: string, ownAddress: string | undefined): string {
  return resolveTarget(target, ownAddress).address;
}

const EVENT_PACKAGES: ReadonlySet<string> = new Set<TransportEventPackage>(['dialog', 'message-summary', 'presence']);

/** Whether a value is one of the event packages the platform's presence server carries. */
export function isEventPackage(value: unknown): value is TransportEventPackage {
  return typeof value === 'string' && EVENT_PACKAGES.has(value);
}
