// The dialog-info document of RFC 4235: the calls of a watched extension.

import { parseXml } from '../subscriptions/xml.js';
import type { XmlElement } from '../subscriptions/xml.js';

const DIALOG_STATES = ['trying', 'proceeding', 'early', 'confirmed', 'terminated'] as const;
export type DialogState = (typeof DIALOG_STATES)[number];

export interface DialogEntry {
  readonly id: string;
  readonly state: DialogState;
  readonly direction: 'inbound' | 'outbound' | undefined;
}

export interface DialogInfo {
  readonly version: number;
  /** Whether it names every dialog there is, or only those that changed. */
  readonly full: boolean;
  readonly dialogs: readonly DialogEntry[];
}

function unreadable(what: string): never {
  throw new SyntaxError(`Not a dialog-info document: ${what}.`);
}

// RFC 4235 names the watched party's part in the dialog.
function directionOf(value: string | undefined): DialogEntry['direction'] {
  if (value === 'recipient') {
    return 'inbound';
  }
  return value === 'initiator' ? 'outbound' : undefined;
}

function dialogOf(element: XmlElement): DialogEntry {
  const id = element.attributes.get('id');
  const named = element.children.find(({ name }) => name === 'state')?.text;
  const state = DIALOG_STATES.find((known) => known === named);
  if (!id || !state) {
    unreadable('a dialog without an id or a known state');
  }
  return { id, state, direction: directionOf(element.attributes.get('direction')) };
}

/** Reads a dialog-info document. Throws a SyntaxError for one that cannot be read. */
export function parseDialogInfo(body: string): DialogInfo {
  const root = parseXml(body);
  const version = root.attributes.get('version')?.trim() ?? '';
  const state = root.attributes.get('state');
  if (root.name !== 'dialog-info' || !/^[0-9]{1,15}$/.test(version) || (state !== 'full' && state !== 'partial')) {
    unreadable('no dialog-info element with a version and a state');
  }
  return {
    version: Number(version),
    full: state === 'full',
    dialogs: root.children.filter(({ name }) => name === 'dialog').map(dialogOf),
  };
}
