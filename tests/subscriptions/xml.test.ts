import { describe, expect, it } from 'vitest';
import { parseXml } from '../../src/subscriptions/xml.js';

describe('the XML reader', () => {
  it('reads elements, attributes and text, and names them without their prefix', () => {
    const root = parseXml('\uFEFF<?xml version="1.0"?>\r\n<!-- a <comment> -->\n<p:a xmlns:p="urn:x" one=\'1\' two = "a&amp;b"><p:b/> hi <c x="/>">t&#65;&#x42;</c ></p:a>\n');
    expect(root.name).toBe('a');
    expect([...root.attributes]).toEqual([['xmlns:p', 'urn:x'], ['one', '1'], ['two', 'a&b']]);
    expect(root.text).toBe('hi');
    expect(root.children.map(({ name, text }) => [name, text])).toEqual([['b', ''], ['c', 'tAB']]);
    expect(root.children[1].attributes.get('x')).toBe('/>');
  });

  it('reads entities once, and character data as it is', () => {
    expect(parseXml('<a>&lt;b&gt; &quot;&apos; &amp;lt;<![CDATA[<c>&amp;]]></a>').text).toBe('<b> "\' &lt;<c>&amp;');
  });

  it.each([
    ['nothing', ''],
    ['text alone', 'hello'],
    ['two roots', '<a/><b/>'],
    ['text after the root', '<a/>b'],
    ['an element left open', '<a><b></b>'],
    ['tags that cross', '<a><b></a></b>'],
    ['an end tag alone', '</a>'],
    ['an end tag that does not end', '<a></a'],
    ['a tag that does not end', '<a'],
    ['a tag cut in an attribute', '<a b="1'],
    ['an attribute without quotes', '<a b=1/>'],
    ['an attribute without a value', '<a b/>'],
    ['an attribute given twice', '<a b="1" b="2"/>'],
    ['attributes run together', '<a b="1"c="2"/>'],
    ['a tag inside an attribute', '<a b="<c>"/>'],
    ['a name missing', '< a/>'],
    ['a comment left open', '<a><!-- </a>'],
    ['character data left open', '<a><![CDATA[ </a>'],
    ['an instruction left open', '<?xml <a/>'],
    ['a bare ampersand', '<a>b & c</a>'],
    ['an entity of an object', '<a>&toString;</a>'],
    ['a character that is none', '<a>&#0;</a>'],
    ['a character out of range', '<a>&#x110000;</a>'],
    ['a surrogate character', '<a>&#xD800;</a>'],
    ['a high surrogate character', '<a>&#xDFFF;</a>'],
    ['a decimal surrogate character', '<a>&#55296;</a>'],
    ['a noncharacter', '<a>&#xFFFE;</a>'],
    ['the last noncharacter', '<a>&#xFFFF;</a>'],
    ['a C0 control', '<a>&#x1;</a>'],
    ['a vertical tab control', '<a>&#xB;</a>'],
    ['a form feed control', '<a>&#xC;</a>'],
    ['a shift out control', '<a>&#xE;</a>'],
    ['a unit separator control', '<a>&#x1F;</a>'],
    ['a decimal control', '<a>&#1;</a>'],
    ['a character reference of letters', '<a>&#xyz;</a>'],
    ['a literal C0 control', '<a>\x07</a>'],
    ['a literal noncharacter in an attribute', '<a b="\uFFFE"/>'],
    ['a literal lone surrogate', '<a>\uD800</a>'],
    ['a literal control in a comment', '<!-- \x07 --><a/>'],
    ['a literal control in CDATA', '<a><![CDATA[\x07]]></a>'],
    ['a literal control in an instruction', '<?pi \x07?><a/>'],
    ['a literal control in a name', '<a\x07/>'],
    ['a document type', '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>'],
  ])('refuses %s', (_what, source) => {
    expect(() => parseXml(source)).toThrow(SyntaxError);
  });

  it('accepts legal literal characters, including U+0085 and a surrogate pair', () => {
    const root = parseXml('<a b="\t\u0085😀">\u0085😀\uFFFD</a>');
    expect(root.attributes.get('b')).toBe('\t\u0085😀');
    expect(root.text).toBe('\u0085😀\uFFFD');
  });

  it.each([
    ['&#x9;', '\t'],
    ['&#xA;', '\n'],
    ['&#xD;', '\r'],
    ['&#9;', '\t'],
    ['&#x20;', ' '],
    ['&#xD7FF;', '\uD7FF'],
    ['&#xE000;', '\uE000'],
    ['&#xFFFD;', '\uFFFD'],
    ['&#x10FFFF;', '\u{10FFFF}'],
  ])('accepts the XML Char boundary reference %s', (reference, value) => {
    expect(parseXml(`<a b="${reference}"/>`).attributes.get('b')).toBe(value);
  });

  it('refuses deep nesting', () => {
    const nested = (depth: number): string => '<a>'.repeat(depth) + '</a>'.repeat(depth);
    expect(() => parseXml(nested(31))).not.toThrow();
    expect(() => parseXml(nested(32))).toThrow(/deeper/);
  });

  it('takes time in proportion to the length of hostile input', () => {
    const size = 64 * 1024;
    const started = performance.now();
    for (const piece of ['<', '<a', '<a ', '&', '&amp', '<!--', '<a b="', '<![CDATA[', ' ', '</', '<a>']) {
      expect(() => parseXml(piece.repeat(Math.floor(size / piece.length)))).toThrow(SyntaxError);
      expect(() => parseXml(`<a>${piece.repeat(Math.floor(size / piece.length))}`)).toThrow(SyntaxError);
    }
    // Generous: each takes about a millisecond, and a reader that backtracks minutes.
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
