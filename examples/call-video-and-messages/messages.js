// The JSON body of an in-call message: read from what the user typed, and
// written as one line of the page's list.

/**
 * Reads the typed text as the `content` of a call message.
 *
 * @param {string} text
 * @returns {{ ok: true, content: unknown } | { ok: false, reason: string }}
 */
export function parseContent(text) {
  if (text.trim() === '') return { ok: false, reason: 'The message is empty.' };
  let content;
  try {
    content = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: `The message is not valid JSON: ${error.message}` };
  }
  // sendMessage() refuses a null content.
  if (content === null) return { ok: false, reason: 'The message has no content: null cannot be sent.' };
  return { ok: true, content };
}

/**
 * One line for a message. The content may be anything the other side sent,
 * so write the line with textContent, never as HTML.
 *
 * @param {'sending' | 'sent' | 'received'} state
 * @param {{ content: unknown }} message
 */
export function messageLine(state, message) {
  return `${state}: ${JSON.stringify(message.content)}`;
}
