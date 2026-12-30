// A reader for the XML documents of notifications. They are untrusted
// input, and the browser's DOMParser is not there in every runtime the SDK
// supports. One pass over the text, with no regular expression over it: a
// document takes time in proportion to its length, whatever it holds.
//
// It reads what RFC 4235 and RFC 3863 documents are made of. A document type
// declaration is refused, so no entity can be defined, let alone expanded.
// Elements are named without their namespace prefix.

/** An element of a document. */
export interface XmlElement {
  /** The name without its namespace prefix. */
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlElement[];
  /** The text directly inside the element, trimmed. */
  readonly text: string;
}

/** The deepest nesting read. The documents of the event packages need about six. */
const MAX_DEPTH = 32;
const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const SPACE = ' \t\r\n';
/** What ends a name. */
const NAME_END = `${SPACE}/>=<"'&`;

class Node implements XmlElement {
  readonly attributes = new Map<string, string>();
  readonly children: Node[] = [];
  readonly name: string;
  raw = '';

  constructor(readonly qualified: string) {
    this.name = qualified.slice(qualified.indexOf(':') + 1);
  }

  get text(): string {
    return this.raw.trim();
  }
}

function malformed(what: string): never {
  throw new SyntaxError(`Not a well-formed XML document: ${what}.`);
}

function character(reference: string): string {
  const hex = reference[1] === 'x';
  const digits = reference.slice(hex ? 2 : 1);
  const code = (hex ? /^[0-9a-f]{1,6}$/i : /^[0-9]{1,7}$/).test(digits) ? Number.parseInt(digits, hex ? 16 : 10) : 0;
  if (!isXmlChar(code)) {
    malformed('a character reference that names no character');
  }
  return String.fromCodePoint(code);
}

/** XML 1.0 Char: tab, LF, CR, U+20..U+D7FF, U+E000..U+FFFD, U+10000..U+10FFFF. */
function isXmlChar(code: number): boolean {
  return code === 0x9 || code === 0xa || code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff);
}

/** Refuses literal characters outside XML 1.0 Char; a surrogate pair is one allowed character. */
function legal(text: string): string {
  for (const symbol of text) {
    if (!isXmlChar(symbol.codePointAt(0)!)) {
      malformed('a character that is not allowed in XML');
    }
  }
  return text;
}

/** Replaces the character references and the five entities XML defines. */
function decode(text: string): string {
  legal(text);
  const [first, ...rest] = text.split('&');
  return first + rest.map((part) => {
    const end = part.indexOf(';');
    const reference = part.slice(0, Math.max(end, 0));
    const value = reference[0] === '#'
      ? character(reference)
      : Object.hasOwn(ENTITIES, reference) ? ENTITIES[reference] : malformed('an entity it does not define');
    return value + part.slice(end + 1);
  }).join('');
}

class Reader {
  private at = 0;
  /** The elements that are open, the document itself first. */
  private readonly open: Node[] = [new Node('')];

  constructor(private readonly source: string) {}

  read(): XmlElement {
    const [document] = this.open;
    while (this.at < this.source.length) {
      const next = this.source.indexOf('<', this.at);
      const end = next < 0 ? this.source.length : next;
      this.inner.raw += decode(this.source.slice(this.at, end));
      this.at = end;
      if (next >= 0) {
        this.markup();
      }
    }
    if (this.open.length > 1 || document.children.length !== 1 || document.text !== '') {
      malformed('it is not one whole element');
    }
    return document.children[0];
  }

  private get inner(): Node {
    return this.open[this.open.length - 1];
  }

  private markup(): void {
    if (this.skips('<!--')) {
      legal(this.upTo('-->'));
    } else if (this.skips('<![CDATA[')) {
      this.inner.raw += legal(this.upTo(']]>'));
    } else if (this.skips('<?')) {
      legal(this.upTo('?>'));
    } else if (this.skips('<!')) {
      malformed('a document type declaration is not read');
    } else if (this.skips('</')) {
      this.closes();
    } else {
      this.at += 1;
      this.opens();
    }
  }

  private closes(): void {
    const name = this.name();
    this.space();
    if (this.open.length === 1 || this.inner.qualified !== name || !this.skips('>')) {
      malformed('an end tag that closes nothing');
    }
    this.open.pop();
  }

  private opens(): void {
    const element = new Node(this.name());
    this.inner.children.push(element);
    for (;;) {
      const spaced = this.space();
      if (this.skips('/>')) {
        return;
      }
      if (this.skips('>')) {
        break;
      }
      if (!spaced) {
        malformed('a tag that does not end');
      }
      this.attribute(element);
    }
    if (this.open.push(element) > MAX_DEPTH) {
      malformed(`elements nested deeper than ${MAX_DEPTH}`);
    }
  }

  private attribute(element: Node): void {
    const name = this.name();
    this.space();
    const equals = this.skips('=');
    this.space();
    const quote = this.source[this.at];
    if (!equals || (quote !== '"' && quote !== "'") || element.attributes.has(name)) {
      malformed('an attribute that cannot be read');
    }
    this.at += 1;
    const value = this.upTo(quote);
    if (value.includes('<')) {
      malformed('an attribute that does not end');
    }
    element.attributes.set(name, decode(value));
  }

  private name(): string {
    const start = this.at;
    while (this.at < this.source.length && !NAME_END.includes(this.source[this.at])) {
      this.at += 1;
    }
    return this.at > start ? legal(this.source.slice(start, this.at)) : malformed('a name is missing');
  }

  /** Skips white space, and says whether there was any. */
  private space(): boolean {
    const start = this.at;
    while (this.at < this.source.length && SPACE.includes(this.source[this.at])) {
      this.at += 1;
    }
    return this.at > start;
  }

  /** Skips the given text when it is what comes next. */
  private skips(text: string): boolean {
    const there = this.source.startsWith(text, this.at);
    this.at += there ? text.length : 0;
    return there;
  }

  /** What comes before the given text, which is skipped too. */
  private upTo(text: string): string {
    const end = this.source.indexOf(text, this.at);
    if (end < 0) {
      malformed('it ends too early');
    }
    const before = this.source.slice(this.at, end);
    this.at = end + text.length;
    return before;
  }
}

/** Reads a document and returns its root element. Throws a SyntaxError for one that is not well formed. */
export function parseXml(source: string): XmlElement {
  return new Reader(source).read();
}
