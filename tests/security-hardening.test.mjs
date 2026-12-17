// Rules added after the Dec 2026 deep security scan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadTs } from './_load-ts.mjs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('Stripe return links must point at RestPilot', async () => {
  const { isAllowedReturnUrl } = await loadTs('src/lib/billing-return-url.ts');
  assert.equal(isAllowedReturnUrl('https://restpilotai.com/profile?checkout=success&session_id={CHECKOUT_SESSION_ID}'), true);
  assert.equal(isAllowedReturnUrl('https://www.restpilotai.com/profile'), true);
  assert.equal(isAllowedReturnUrl('https://shift-rest-ai.lovable.app/profile'), true);
  assert.equal(isAllowedReturnUrl('https://id-preview--8243527a-2b83-4fe2-aa6d-60b0ae194313.lovable.app/profile'), true);
  assert.equal(isAllowedReturnUrl('https://evil.example/profile'), false);
  assert.equal(isAllowedReturnUrl('https://restpilotai.com.evil.example/profile'), false);
  assert.equal(isAllowedReturnUrl('https://other-app.lovable.app/profile'), false);
  assert.equal(isAllowedReturnUrl('https://restpilotai.com@evil.example/'), false);
  assert.equal(isAllowedReturnUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedReturnUrl('http://restpilotai.com/profile'), false);
  assert.equal(isAllowedReturnUrl('https://staging.example/profile', 'https://staging.example/_serverFn/x'), true);
});

test('calendar feeds must be public websites', async () => {
  const { feedUrlRefusal } = await loadTs('src/lib/calendar/url-guard.ts');
  for (const ok of ['https://calendar.google.com/calendar/ical/x/basic.ics', 'http://example.com/a.ics', 'https://8.8.8.8/a.ics']) {
    assert.equal(feedUrlRefusal(ok), null, ok);
  }
  for (const bad of [
    'http://localhost/a.ics', 'http://127.0.0.1/a.ics', 'http://10.0.0.5/a.ics', 'http://192.168.1.1/a.ics',
    'http://172.20.0.1/a.ics', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/a.ics',
    'http://2130706433/a.ics', 'http://0x7f.0.0.1/a.ics', 'https://intranet/a.ics', 'https://db.internal/a.ics',
    'https://example.com:8443/a.ics', 'https://user:pw@example.com/a.ics', 'ftp://example.com/a.ics',
  ]) {
    assert.notEqual(feedUrlRefusal(bad), null, bad);
  }
});

test('speech only uses the voices RestPilot offers', async () => {
  const { resolveElevenVoice, DEFAULT_ELEVEN_VOICE } = await loadTs('src/lib/companion/eleven-voices.ts');
  assert.equal(resolveElevenVoice('JBFqnCBsd6RMkjVDRZzb'), 'JBFqnCBsd6RMkjVDRZzb');
  assert.equal(resolveElevenVoice('SomeoneElsesClonedVoice1'), DEFAULT_ELEVEN_VOICE);
  assert.equal(resolveElevenVoice(undefined), DEFAULT_ELEVEN_VOICE);
  assert.match(read('src/routes/api/tts-elevenlabs.ts'), /resolveElevenVoice\(reqBody\.voice\)/);
});

test('contact acknowledgement carries no visitor-written text', () => {
  const src = read('src/routes/api/public/contact.ts');
  assert.doesNotMatch(src, /templateData:\s*\{\s*name/);
  assert.match(src, /bucket: "contact-ack"/);
});

test('app emails go only to the signed-in person, and tokens stay out of logs', () => {
  assert.match(read('src/routes/lovable/email/transactional/send.ts'), /effectiveRecipient\.trim\(\)\.toLowerCase\(\) !== user\.email\.toLowerCase\(\)/);
  assert.doesNotMatch(read('src/routes/email/unsubscribe.ts'), /console\.[a-z]+\([^)]*\btoken\b\s*\}/);
});
