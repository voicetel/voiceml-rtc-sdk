// The format of a text message: a message/cpim envelope (RFC 3862) that names
// the message and asks for receipts, and the receipt itself, an IMDN report
// (RFC 5438) in the same envelope. The VoiceML phone apps write and read the
// same two.

export const CPIM_TYPE = 'message/cpim';
export const IMDN_TYPE = 'message/imdn+xml';

const IMDN_NAMESPACE = 'urn:ietf:params:imdn';
/** VoiceML's own headers: one per media link in the text. */
const VML_NAMESPACE = 'https://voiceml.voicetel.com/ns/cpim';
const MEDIA = /^(ME[0-9a-f]{32})\s*;\s*type=([\w.+-]+\/[\w.+-]+)\s*$/i;

/** What a receipt says of a message: it arrived, it was read, or it could not be delivered. */
export type TextReceiptStatus = 'delivered' | 'read' | 'failed';

/** One picture, video or file a text links to. */
export interface TextMedia {
  /** The media's SID, which is also in its link in the text. */
  sid: string;
  /** Its media type, such as `image/jpeg`. */
  type: string;
}

export interface CpimEnvelope {
  messageId: string | undefined;
  sentAt: Date | undefined;
  /** What the sender asks to be told: `positive-delivery`, `display`. */
  dispositions: string[];
  contentType: string;
  media: TextMedia[];
  content: string;
}

/** The media type of a Content-Type value, without its parameters. */
export function mediaType(value: string | undefined): string {
  return (value ?? '').split(';')[0].trim().toLowerCase();
}

// A header value on one line, so that it cannot add a header of its own.
function line(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** Wraps content in an envelope. The addresses are SIP URIs that were checked. */
export function buildCpim(message: {
  from: string;
  to: string;
  messageId: string;
  content: string;
  contentType: string;
  requestReceipts?: boolean;
  media?: readonly TextMedia[] | undefined;
}): string {
  const headers = [
    `From: <${message.from}>`,
    `To: <${line(message.to)}>`,
    `DateTime: ${new Date().toISOString()}`,
    `NS: imdn <${IMDN_NAMESPACE}>`,
    `imdn.Message-ID: ${line(message.messageId)}`,
  ];
  if (message.requestReceipts) {
    headers.push('imdn.Disposition-Notification: positive-delivery, display');
  }
  if (message.media?.length) {
    headers.push(`NS: vml <${VML_NAMESPACE}>`);
    for (const { sid, type } of message.media) {
      headers.push(`vml.Media: ${line(sid)}; type=${line(type)}`);
    }
  }

  return `${headers.join('\r\n')}\r\n\r\nContent-Type: ${message.contentType}; charset=utf-8\r\n\r\n${message.content}`;
}

// Cuts text at its first blank line, whatever its line endings.
function cut(text: string): [head: string, rest: string] | undefined {
  const blank = /\r?\n\r?\n/.exec(text);
  return blank ? [text.slice(0, blank.index), text.slice(blank.index + blank[0].length)] : undefined;
}

function headersOf(block: string): Array<[name: string, value: string]> {
  return block.split(/\r?\n/).flatMap((entry) => {
    const colon = entry.indexOf(':');
    return colon > 0 ? [[entry.slice(0, colon).trim().toLowerCase(), entry.slice(colon + 1).trim()] as [string, string]] : [];
  });
}

/** Reads an envelope, or gives undefined for a body that is none. */
export function parseCpim(body: string): CpimEnvelope | undefined {
  const outer = cut(body);
  const inner = outer && cut(outer[1]);
  if (!outer || !inner) {
    return undefined;
  }

  const headers = headersOf(outer[0]);
  const valueOf = (name: string): string | undefined => headers.find(([each]) => each === name)?.[1];
  const sentAt = new Date(valueOf('datetime') ?? '');

  // The sender chooses the prefixes bound to each namespace (RFC 3862 §3.4).
  const namespacePrefixes = (uri: string): string[] =>
    headers.flatMap(([name, value]) => {
      const namespace = name === 'ns' ? /^(\S+)\s*<([^>]*)>$/.exec(value) : null;
      return namespace?.[2] === uri ? [namespace[1].toLowerCase()] : [];
    });
  const mediaNames = namespacePrefixes(VML_NAMESPACE).map((prefix) => `${prefix}.media`);
  const imdnPrefixes = [...namespacePrefixes(IMDN_NAMESPACE), 'imdn'];
  const imdnValue = (field: string): string | undefined => {
    for (const prefix of imdnPrefixes) {
      const value = valueOf(`${prefix}.${field}`);
      if (value) {
        return value;
      }
    }
    return undefined;
  };

  return {
    messageId: imdnValue('message-id') || undefined,
    sentAt: Number.isNaN(sentAt.getTime()) ? undefined : sentAt,
    dispositions: (imdnValue('disposition-notification') ?? '').split(',').map((each) => each.trim().toLowerCase()),
    contentType: mediaType(headersOf(inner[0]).find(([name]) => name === 'content-type')?.[1]) || 'text/plain',
    media: headers.flatMap(([name, value]) => {
      const media = mediaNames.includes(name) ? MEDIA.exec(value) : null;
      return media ? [{ sid: media[1], type: media[2].toLowerCase() }] : [];
    }),
    content: inner[1],
  };
}

const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escapeXml(text: string): string {
  return text.replace(/[&<>"]/g, (character) => XML_ENTITIES[character]);
}

function unescapeXml(text: string): string {
  return Object.entries(XML_ENTITIES)
    .reverse()
    .reduce((result, [character, entity]) => result.replaceAll(entity, character), text);
}

/** The report that a message arrived or was read. */
export function buildReceipt(messageId: string, status: 'delivered' | 'read', recipient: string): string {
  const report =
    status === 'read'
      ? '<display-notification><status><displayed/></status></display-notification>'
      : '<delivery-notification><status><delivered/></status></delivery-notification>';

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\r\n' +
    `<imdn xmlns="urn:ietf:params:xml:ns:imdn"><message-id>${escapeXml(messageId)}</message-id>` +
    `<datetime>${new Date().toISOString()}</datetime><recipient-uri>${escapeXml(recipient)}</recipient-uri>${report}</imdn>`
  );
}

/** Whether content is a report, by its type or by its shape: a stored one can lose its type. */
export function isReceipt(contentType: string, content: string): boolean {
  if (contentType === IMDN_TYPE) {
    return true;
  }
  return /^\s*(<\?xml[^>]*>\s*)?<imdn[\s>]/i.test(content) && parseReceipt(content) !== undefined;
}

/** Reads a report. One that names no message, or a status there is no name for, gives undefined. */
export function parseReceipt(xml: string): { messageId: string; status: TextReceiptStatus } | undefined {
  // Capture everything up to '<' and trim in code: the older
  // \s*([^<]+?)\s* pattern had three adjacent whitespace-capable quantifiers
  // and backtracked cubically on an unterminated message-id.
  const messageId = /<message-id>([^<]*)<\/message-id>/i.exec(xml)?.[1].trim();
  const status = /<status>\s*<(displayed|delivered|failed)\s*\/?>/i.exec(xml)?.[1].toLowerCase();
  if (!messageId || !status) {
    return undefined;
  }

  return { messageId: unescapeXml(messageId), status: status === 'displayed' ? 'read' : (status as TextReceiptStatus) };
}
