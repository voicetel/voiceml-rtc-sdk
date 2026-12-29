// The message summary of RFC 3842: whether messages wait, and how many of
// them are voice messages. The other message classes are not read.

export interface MessageSummary {
  readonly waiting: boolean;
  readonly newMessages?: number;
  readonly oldMessages?: number;
  readonly newUrgent?: number;
  readonly oldUrgent?: number;
}

/** The most RFC 3842 lets a count be: a larger one is read as this. */
const MAX_COUNT = 2 ** 32 - 1;
/** `new/old`, and the urgent ones among them in parentheses. Neighbouring parts share no character, so it cannot backtrack. */
const COUNTS = /^([0-9]+)[ \t]*\/[ \t]*([0-9]+)(?:[ \t]*\([ \t]*([0-9]+)[ \t]*\/[ \t]*([0-9]+)[ \t]*\))?$/;

function unreadable(what: string): never {
  throw new SyntaxError(`Not a message summary: ${what}.`);
}

/** The summary lines by name in lower case. A blank line ends them: what follows describes single messages. */
function summaryLines(body: string): Map<string, string> {
  const lines = new Map<string, string>();
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (line.trim() === '' && lines.size > 0) {
      break;
    }
    const colon = line.indexOf(':');
    // One that starts with white space continues the line before it, which is none of the two read here.
    if (colon <= 0 || line[0] === ' ' || line[0] === '\t') {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (lines.has(name)) {
      unreadable('a line is there twice');
    }
    lines.set(name, line.slice(colon + 1).trim());
  }
  return lines;
}

function countsOf(line: string): Omit<MessageSummary, 'waiting'> {
  const match = COUNTS.exec(line);
  if (!match) {
    unreadable('the voice messages are not counted as new/old');
  }
  const [newMessages, oldMessages, newUrgent, oldUrgent] = match.slice(1)
    .map((count) => (count === undefined ? 0 : Math.min(Number(count), MAX_COUNT)));
  return match[3] === undefined ? { newMessages, oldMessages } : { newMessages, oldMessages, newUrgent, oldUrgent };
}

/** Reads a message summary. Throws a SyntaxError for one that cannot be read. */
export function parseMessageSummary(body: string): MessageSummary {
  const lines = summaryLines(body);
  const status = lines.get('messages-waiting')?.toLowerCase();
  if (status !== 'yes' && status !== 'no') {
    unreadable('it does not say whether messages are waiting');
  }
  const counts = lines.get('voice-message');
  return { waiting: status === 'yes', ...(counts === undefined ? {} : countsOf(counts)) };
}
