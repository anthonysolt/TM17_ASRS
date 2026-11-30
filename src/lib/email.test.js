const sendMail = vi.hoisted(() => vi.fn());
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));

import { escapeHtml, getAppUrl, sendSignupVerificationEmail } from '@/lib/email';

describe('email', () => {
  beforeEach(() => sendMail.mockReset());

  test('escapes names in the HTML body', async () => {
    await sendSignupVerificationEmail({
      to: 'victim@example.com',
      firstName: '<a href="https://phish.example">Click</a>\nInjected line',
      token: 'abc',
    });

    const { html, text } = sendMail.mock.calls[0][0];
    expect(html).not.toContain('<a href="https://phish.example">');
    expect(html).toContain('&lt;a href=&quot;https://phish.example&quot;&gt;');
    expect(text).not.toContain('\nInjected line');
  });

  test('escapeHtml escapes markup characters', () => {
    expect(escapeHtml(`<b>"Tom" & 'Jerry'</b>`)).toBe('&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;');
  });

  test('getAppUrl requires a public https address in production', () => {
    expect(() => getAppUrl({ NODE_ENV: 'production' })).toThrow(/APP_URL/);
    expect(() => getAppUrl({ NODE_ENV: 'production', APP_URL: 'http://asrs.example.org' })).toThrow();
    expect(() => getAppUrl({ NODE_ENV: 'production', APP_URL: 'https://localhost:3000' })).toThrow();
    expect(getAppUrl({ NODE_ENV: 'production', APP_URL: 'https://asrs.example.org/' })).toBe('https://asrs.example.org');
    expect(getAppUrl({ NODE_ENV: 'development' })).toBe('http://localhost:3000');
  });
});
