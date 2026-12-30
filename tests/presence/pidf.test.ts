// The presence document: the examples of RFC 3863 and RFC 4480, several
// tuples for one address, what is refused, and what is written.

import { describe, expect, it } from 'vitest';
import { InvalidArgumentError } from '../../src/errors.js';
import type { PresencePublished, PresenceStatus } from '../../src/index.js';
import { MAX_NOTE, checkPublished, parsePidf, writePidf } from '../../src/presence/pidf.js';
import { parseXml } from '../../src/subscriptions/xml.js';

const ENTITY = 'sip:alice@client.vml.voice.tel';
const document = (inside: string): string => `<presence xmlns="urn:ietf:params:xml:ns:pidf" entity="${ENTITY}">${inside}</presence>`;
const tuple = (basic: string, more = ''): string => `<tuple id="t"><status><basic>${basic}</basic></status>${more}</tuple>`;
const person = (activity: string, more = ''): string => `<person id="p"><activities><${activity}/></activities>${more}</person>`;

describe('reading a presence document', () => {
  it('reads the examples of RFC 3863', () => {
    // Section 4.3.1: the default namespace.
    expect(parsePidf(`<?xml version="1.0" encoding="UTF-8"?>
      <presence xmlns="urn:ietf:params:xml:ns:pidf" entity="pres:someone@example.com">
        <tuple id="sg89ae">
          <status><basic>open</basic></status>
          <contact priority="0.8">tel:+09012345678</contact>
        </tuple>
      </presence>`)).toStrictEqual({ status: 'available' });
    // Section 4.3.2: several tuples, extensions, and notes in two languages.
    expect(parsePidf(`<?xml version="1.0" encoding="UTF-8"?>
      <impp:presence xmlns:impp="urn:ietf:params:xml:ns:pidf"
          xmlns:myex="http://id.example.com/presence/" entity="pres:someone@example.com">
        <impp:tuple id="bs35r9">
          <impp:status><impp:basic>open</impp:basic><myex:location>home</myex:location></impp:status>
          <impp:contact priority="0.8">im:someone@mobilecarrier.net</impp:contact>
          <impp:note xml:lang="en">Don't Disturb Please!</impp:note>
          <impp:note xml:lang="fr">Ne derangez pas, s'il vous plait</impp:note>
          <impp:timestamp>2001-10-27T16:49:29Z</impp:timestamp>
        </impp:tuple>
        <impp:tuple id="eg92n8">
          <impp:status><impp:basic>open</impp:basic></impp:status>
          <impp:contact priority="1.0">mailto:someone@example.com</impp:contact>
        </impp:tuple>
        <impp:note>I'll be in Tokyo next week</impp:note>
      </impp:presence>`)).toStrictEqual({ status: 'available', note: "Don't Disturb Please!" });
  });

  it('reads the activities of a person, as RFC 4480 writes them', () => {
    expect(parsePidf(`<?xml version="1.0" encoding="UTF-8"?>
      <presence xmlns="urn:ietf:params:xml:ns:pidf" xmlns:dm="urn:ietf:params:xml:ns:pidf:data-model"
          xmlns:rpid="urn:ietf:params:xml:ns:pidf:rpid" entity="pres:someone@example.com">
        <tuple id="bs35r9"><status><basic>open</basic></status>
          <rpid:relationship><rpid:self/></rpid:relationship><note xml:lang="en">Best way to contact me</note></tuple>
        <dm:person id="p1">
          <rpid:activities from="2005-05-30T12:00:00+05:00"><rpid:note>Far away</rpid:note><rpid:away/></rpid:activities>
          <rpid:mood><rpid:angry/></rpid:mood>
        </dm:person>
      </presence>`)).toStrictEqual({ status: 'away', note: 'Far away' });
  });

  it.each<[string, PresenceStatus]>([
    [tuple('open'), 'available'],
    [tuple('closed'), 'offline'],
    ['', 'unknown'],
    [tuple('maybe'), 'unknown'],
    ['<tuple id="t"><status/></tuple>', 'unknown'],
    // One device closed and another open is somebody who can be reached.
    [tuple('closed') + tuple('open'), 'available'],
    [tuple('closed') + tuple('closed'), 'offline'],
    [tuple('open') + person('busy'), 'busy'],
    [tuple('open') + person('on-the-phone'), 'busy'],
    [tuple('open') + person('meal'), 'away'],
    [tuple('open') + person('dnd'), 'dnd'],
    [tuple('open') + person('working'), 'available'],
    [person('away'), 'away'],
    // The strongest of several.
    [tuple('open') + person('away') + person('busy'), 'busy'],
    [tuple('open') + person('busy') + person('do-not-disturb'), 'dnd'],
    // Phones publish closed with the activity that explains it.
    [tuple('closed') + person('busy'), 'busy'],
    [tuple('closed') + person('permanent-absence'), 'offline'],
    // Outside a person, where some phones write them.
    [tuple('open', '<activities><busy/></activities>'), 'busy'],
    ['<tuple id="t"><status><basic>open</basic><activities><away/></activities></status></tuple>', 'away'],
    [`${tuple('open')}<activities><away/></activities>`, 'away'],
  ])('%s is %s', (inside, status) => {
    expect(parsePidf(document(inside))).toStrictEqual({ status });
  });

  it('takes the note of the person first, then of an open tuple, then of the document', () => {
    const closed = tuple('closed', '<note>Desk</note>');
    const open = tuple('open', '<note>Mobile</note>');
    expect(parsePidf(document(`<note>All</note>${closed}${open}${person('busy', '<note>Me</note>')}`)).note).toBe('Me');
    expect(parsePidf(document(`<note>All</note>${closed}${open}`)).note).toBe('Mobile');
    expect(parsePidf(document(`<note>All</note>${closed}`)).note).toBe('Desk');
    expect(parsePidf(document(`<note>All</note>${tuple('open', '<note> </note>')}`)).note).toBe('All');
  });

  it('gives a note as one line of plain text, no longer than a note may be', () => {
    const note = (text: string): string | undefined => parsePidf(document(tuple('open', `<note>${text}</note>`))).note;
    expect(note('Back\r\n  at&#9;5 \u0085')).toBe('Back at 5');
    expect(note('&lt;img src=x onerror=alert(1)&gt;')).toBe('<img src=x onerror=alert(1)>');
    expect(note('😀'.repeat(MAX_NOTE))).toBe('😀'.repeat(MAX_NOTE));
    expect(note('😀'.repeat(MAX_NOTE + 1))).toBe(`${'😀'.repeat(MAX_NOTE - 1)}…`);
  });

  it.each(['', 'open', '<presence>', '<dialog-info/>', '<!DOCTYPE presence []><presence/>', '<presence>&bomb;</presence>'])('refuses %j', (body) => {
    expect(() => parsePidf(body)).toThrow(SyntaxError);
  });
});

describe('writing a presence document', () => {
  it.each<PresencePublished>([
    { status: 'available' }, { status: 'away', note: 'Lunch' }, { status: 'busy' }, { status: 'dnd', note: 'No <calls> & "no" texts' }, { status: 'offline' },
  ])('writes $status so that it reads the same', (presence) => {
    const body = writePidf(ENTITY, checkPublished(presence));
    expect(parsePidf(body)).toStrictEqual(presence);
    const root = parseXml(body);
    expect(root.attributes.get('entity')).toBe(ENTITY);
    expect(root.children[0].name).toBe('tuple');
  });

  it('writes do-not-disturb as busy too, for a reader that knows only the standard activities', () => {
    expect(writePidf(ENTITY, { status: 'dnd' })).toContain('<rpid:activities><rpid:busy/><vml:do-not-disturb/></rpid:activities>');
  });

  it('escapes the address', () => {
    expect(parseXml(writePidf('sip:a&"b<@c', { status: 'available' })).attributes.get('entity')).toBe('sip:a&"b<@c');
  });

  it('cleans a note of what XML cannot carry', () => {
    const presence = checkPublished({ status: 'away', note: ' Back\u0000 at\n5 \ud800\uffff' });
    expect(presence).toStrictEqual({ status: 'away', note: 'Back at 5' });
    expect(Object.isFrozen(presence)).toBe(true);
    expect(checkPublished({ status: 'away', note: ' \n' })).toStrictEqual({ status: 'away' });
  });

  it.each([
    undefined, {}, { status: 'unknown' }, { status: 'toString' }, { status: 1 },
    { status: 'away', note: 5 }, { status: 'away', note: 'x'.repeat(MAX_NOTE + 1) },
  ])('refuses to publish %j', (presence) => {
    expect(() => checkPublished(presence as unknown as PresencePublished)).toThrow(InvalidArgumentError);
  });
});
