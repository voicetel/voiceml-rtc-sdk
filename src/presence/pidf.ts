// The presence document: PIDF (RFC 3863) with the activities of RPID
// (RFC 4480), read from notifications and written for a publication.
//
// Basic status says open or closed, and an activity says more. The activities
// have no do-not-disturb: it is published as busy, which every reader knows,
// with an element of VoiceML's own beside it.

import { InvalidArgumentError } from '../errors.js';
import { parseXml } from '../subscriptions/xml.js';
import type { XmlElement } from '../subscriptions/xml.js';
import type { PresencePublished, PresenceStatus } from '../types.js';

/** The most characters of a note, read or published. */
export const MAX_NOTE = 256;

const DND = 'do-not-disturb';
/** What the activities in common use say, the strongest first. Any other says nothing. */
const ACTIVITIES: ReadonlyArray<readonly [PresenceStatus, ReadonlySet<string>]> = [
  ['dnd', new Set([DND, 'dnd'])],
  ['busy', new Set(['busy', 'on-the-phone', 'meeting', 'appointment', 'presentation', 'performance', 'steering', 'worship'])],
  ['away', new Set([
    'away', 'breakfast', 'dinner', 'holiday', 'in-transit', 'meal', 'playing', 'shopping', 'sleeping', 'spectator', 'travel', 'tv', 'vacation',
  ])],
];
/** The basic status and the activities of each status that can be published. */
const PUBLISHED: Readonly<Partial<Record<PresenceStatus, readonly [basic: string, activities: string]>>> = {
  available: ['open', ''],
  away: ['open', '<rpid:away/>'],
  busy: ['open', '<rpid:busy/>'],
  dnd: ['open', `<rpid:busy/><vml:${DND}/>`],
  offline: ['closed', ''],
};

function named(elements: readonly XmlElement[], name: string): XmlElement[] {
  return elements.filter((element) => element.name === name);
}

/** The text of a note on one line: no control characters, nothing XML cannot carry, and no longer than a note may be. */
function plain(text: string): string {
  const characters = Array.from(text.replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, ' ').split(' ').filter(Boolean).join(' '));
  return characters.length > MAX_NOTE ? `${characters.slice(0, MAX_NOTE - 1).join('')}…` : characters.join('');
}

/** The first note that says something, of the person, then of the tuples, then of the document. */
function noteOf(document: XmlElement, people: readonly XmlElement[], tuples: readonly XmlElement[]): string {
  const holders = [...people, ...people.flatMap((person) => named(person.children, 'activities')), ...tuples, document];
  for (const holder of holders) {
    for (const note of named(holder.children, 'note')) {
      const text = plain(note.text);
      if (text !== '') {
        return text;
      }
    }
  }
  return '';
}

function statusOf(basics: ReadonlySet<string>, activities: ReadonlySet<string>): PresenceStatus {
  // An activity wins over closed: phones publish closed for busy and do-not-disturb as well.
  for (const [status, names] of ACTIVITIES) {
    if ([...activities].some((activity) => names.has(activity))) {
      return status;
    }
  }
  if (basics.has('open')) {
    return 'available';
  }
  return basics.has('closed') ? 'offline' : 'unknown';
}

/**
 * Reads a presence document. One address can have several tuples, one for
 * each device that published: open on any of them is open. Throws a
 * SyntaxError for a document that cannot be read.
 */
export function parsePidf(body: string): PresencePublished {
  const document = parseXml(body);
  if (document.name !== 'presence') {
    throw new SyntaxError('Not a presence document.');
  }
  const tuples = named(document.children, 'tuple');
  const people = named(document.children, 'person');
  const states = tuples.flatMap((tuple) => named(tuple.children, 'status'));
  const basics = new Set(states.flatMap((state) => named(state.children, 'basic')).map((basic) => basic.text));
  // RPID has them in the person; some phones write them in the tuple, or in its status.
  const activities = new Set([document, ...people, ...tuples, ...states]
    .flatMap((holder) => named(holder.children, 'activities'))
    .flatMap((element) => element.children.map((activity) => activity.name)));
  const status = statusOf(basics, activities);
  const open = tuples.filter((tuple) => named(tuple.children, 'status').some((state) => named(state.children, 'basic').some(({ text }) => text === 'open')));
  const note = noteOf(document, people, open.length > 0 ? open : tuples);
  return note === '' ? { status } : { status, note };
}

/** What is published of what an application asked for. Throws for a status that cannot be published, and for a note that is too long. */
export function checkPublished(presence: PresencePublished): PresencePublished {
  const { status, note } = presence ?? {};
  if (typeof status !== 'string' || !Object.hasOwn(PUBLISHED, status)) {
    throw new InvalidArgumentError(`A status to publish is one of ${Object.keys(PUBLISHED).join(', ')}.`);
  }
  if (note !== undefined && (typeof note !== 'string' || Array.from(note).length > MAX_NOTE)) {
    throw new InvalidArgumentError(`A note is a text of at most ${MAX_NOTE} characters.`);
  }
  const text = plain(note ?? '');
  return Object.freeze(text === '' ? { status } : { status, note: text });
}

function escape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** Writes the presence document of an address. `presence` has been through checkPublished. */
export function writePidf(address: string, { status, note }: PresencePublished): string {
  const [basic, activities] = PUBLISHED[status]!;
  const text = note === undefined ? '' : `<note>${escape(note)}</note>`;
  const person = activities === '' ? '' : `<dm:person id="p1"><rpid:activities>${activities}</rpid:activities></dm:person>`;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<presence xmlns="urn:ietf:params:xml:ns:pidf" xmlns:dm="urn:ietf:params:xml:ns:pidf:data-model"'
    + ' xmlns:rpid="urn:ietf:params:xml:ns:pidf:rpid" xmlns:vml="https://voiceml.com/ns/presence"'
    + ` entity="${escape(address)}"><tuple id="t1"><status><basic>${basic}</basic></status>${text}</tuple>${person}</presence>`;
}
