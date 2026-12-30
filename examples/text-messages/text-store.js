// The texts of one identity, kept in localStorage (or anything shaped like it).
//
// Every change reads the store again and writes it back before it returns, so
// a text is saved once addReceived() returned, and two tabs share one list. A
// change that cannot be written throws and leaves the store as it was.

const same = (a, b) => a.from === b.from && a.id === b.id;

/**
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>} storage
 * @param {string} identity Who the texts belong to
 */
export function openTextStore(storage, identity) {
  const key = `voiceml-text-messages:${identity}`;
  const read = () => JSON.parse(storage.getItem(key) ?? '{"received":[],"sent":[]}');
  const change = (edit) => {
    const texts = read();
    const result = edit(texts);
    storage.setItem(key, JSON.stringify(texts));
    return result;
  };

  return {
    key,
    read,

    /** Saves a text that arrived. False when it is here already, by `from` and `id`. */
    addReceived(message) {
      return change(({ received }) => {
        if (received.some((each) => same(each, message))) return false;
        received.push({ ...message, isRead: false });
        return true;
      });
    },

    /** Notes that the user read a text. */
    markRead(message) {
      change(({ received }) => {
        for (const each of received) if (same(each, message)) each.isRead = true;
      });
    },

    /** Saves a text about to be sent, under the ID its receipts will name. */
    addSent(text) {
      change(({ sent }) => sent.push(text));
    },

    /** Changes a sent text with `edit`. False when no text has this ID. */
    updateSent(id, edit) {
      return change(({ sent }) => {
        const text = sent.find((each) => each.id === id);
        if (!text) return false;
        Object.assign(text, edit(text));
        return true;
      });
    },

    /** Forgets every text of this identity. */
    clear() {
      storage.removeItem(key);
    },
  };
}

/** The received texts by the address they came from, in order of arrival. */
export function bySender(received) {
  const senders = new Map();
  for (const message of received) {
    if (!senders.has(message.from)) senders.set(message.from, []);
    senders.get(message.from).push(message);
  }
  return senders;
}
