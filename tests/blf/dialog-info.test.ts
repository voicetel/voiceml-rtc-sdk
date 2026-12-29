import { describe, expect, it } from 'vitest';
import { parseDialogInfo } from '../../src/blf/dialog-info.js';

describe('a dialog-info document', () => {
  // RFC 4235, section 6.1: alice's phone as it places a call.
  it('reads the examples of RFC 4235', () => {
    expect(parseDialogInfo(`<?xml version="1.0"?>
      <dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" version="0" state="full" entity="sip:alice@example.com">
      </dialog-info>`)).toEqual({ version: 0, full: true, dialogs: [] });

    expect(parseDialogInfo(`<?xml version="1.0"?>
      <dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" version="1" state="partial" entity="sip:alice@example.com">
        <dialog id="as7d900as8" call-id="a84b4c76e66710" local-tag="1928301774" direction="initiator">
          <state event="rejected" code="486">terminated</state>
          <duration>145</duration>
        </dialog>
      </dialog-info>`)).toEqual({ version: 1, full: false, dialogs: [{ id: 'as7d900as8', state: 'terminated', direction: 'outbound' }] });

    expect(parseDialogInfo(`<?xml version="1.0" encoding="UTF-8"?>
      <dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" version="2" state="partial" entity="sip:alice@example.com">
        <dialog id="as7d900as8" call-id="a84b4c76e66710" local-tag="1928301774" remote-tag="hh76a" direction="recipient">
          <state reason="replaced">confirmed</state>
          <local><identity display="Alice">sip:alice@example.com</identity>
            <target uri="sip:alice@pc33.example.com"><param pname="+sip.rendering" pval="yes"/></target></local>
          <remote><identity display="Bob">sip:bob@example.org</identity></remote>
        </dialog>
      </dialog-info>`)).toEqual({ version: 2, full: false, dialogs: [{ id: 'as7d900as8', state: 'confirmed', direction: 'inbound' }] });
  });

  // The document of the edge's presence lab, with synthetic identifiers.
  it('reads the edge\'s document, with a padded version, no direction, and elements it does not know', () => {
    expect(parseDialogInfo('<?xml version="1.0"?>'
      + '<dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" xmlns:v="urn:v" version="3          " state="full" entity="sip:1001@example.invalid">'
      + '<v:extra>9</v:extra><dialog id="d1"><v:more/><state>early</state></dialog></dialog-info>'))
      .toEqual({ version: 3, full: true, dialogs: [{ id: 'd1', state: 'early', direction: undefined }] });
  });

  it.each([
    ['another document', '<presence version="1" state="full"/>'],
    ['no version', '<dialog-info state="full"/>'],
    ['a version that is no number', '<dialog-info version="-1" state="full"/>'],
    ['no state', '<dialog-info version="1"/>'],
    ['a state it does not know', '<dialog-info version="1" state="some"/>'],
    ['a dialog without an id', '<dialog-info version="1" state="full"><dialog><state>early</state></dialog></dialog-info>'],
    ['a dialog without a state', '<dialog-info version="1" state="full"><dialog id="a"/></dialog-info>'],
    ['a dialog in no known state', '<dialog-info version="1" state="full"><dialog id="a"><state>held</state></dialog></dialog-info>'],
    ['no XML', 'busy'],
  ])('refuses %s', (_what, body) => {
    expect(() => parseDialogInfo(body)).toThrow(SyntaxError);
  });
});
