import { describe, expect, it } from 'vitest';
import { htmlToText } from '../src/htmlToText.js';

describe('htmlToText', () => {
  it('keeps text, drops tags, scripts and styles', () => {
    const html = '<html><head><style>p{color:red}</style><title>x</title></head><body><p>Hello&nbsp;<b>Alex</b>,</p><script>alert(1)</script><p>Your order &amp; receipt &#8212; done&#x21;</p></body></html>';
    expect(htmlToText(html)).toBe('Hello Alex,\n\nYour order & receipt — done!');
  });

  it('turns list items and line breaks into lines', () => {
    expect(htmlToText('<ul><li>One</li><li>Two</li></ul>Line<br>Next')).toBe('• One\n• Two\nLine\nNext');
  });

  it('handles unclosed tags and comments without hanging', () => {
    expect(htmlToText('a <!-- hidden --> b <script>never closed')).toBe('a b');
    expect(htmlToText('text <b unterminated')).toBe('text');
  });

  it('decodes numeric entities in range and leaves the rest as written', () => {
    expect(htmlToText('&#65;&#x42;&#X43;&#0; &#1114111;|&#1114112; &#x110000; &bogus; &AMP;')).toBe('ABC\u0000 \u{10FFFF}|&#1114112; &#x110000; &bogus; &');
  });

  it('spaces table cells, drops comments even with tags inside, and tidies whitespace', () => {
    expect(htmlToText('<table><tr><td>a</td><th>b</th></tr></table>')).toBe('a b');
    expect(htmlToText('x<!-- <p>no</p> -->y<!--->z')).toBe('xy');
    expect(htmlToText('<h1>Title</h1>  \n  \n\n\n  body <x-tag>  <1notatag>')).toBe('Title\n\nbody');
    expect(htmlToText('<P>One</P><DIV>Two</DIV><Br>Three<hr/>')).toBe('One\n\nTwo\n\nThree');
  });

  it('stays fast on hostile input', () => {
    const nasty = '<script>'.repeat(50_000) + '<'.repeat(200_000) + '<div '.repeat(100_000);
    const start = Date.now();
    htmlToText(nasty);
    expect(Date.now() - start).toBeLessThan(2_000);
  });
});
