/**
 * Cloudflare Worker for karmijnsimons.com.
 * Static pages are served from ./dist by the assets binding; this script only
 * handles the contact form at POST /api/contact and emails it to Karmijn.
 */

interface EmailAddress {
  email: string;
  name?: string;
}
interface SendEmail {
  send(message: {
    to: string | EmailAddress | (string | EmailAddress)[];
    from: string | EmailAddress;
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string | EmailAddress;
  }): Promise<{ messageId: string }>;
}
interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  EMAIL: SendEmail;
  // Turnstile secret, stored as a Worker secret (never in this repo).
  TURNSTILE_SECRET_KEY?: string;
  // Comma-separated hostnames a Turnstile token may come from, set in wrangler.jsonc.
  TURNSTILE_HOSTNAMES?: string;
  // Workers rate limiting binding, configured in wrangler.jsonc.
  FORM_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

// Must be a verified destination address on the Cloudflare account (Email Service > Destination addresses).
// Studio Heem has its own site and form (Worker "studioheem"), which mails karmijn@studioheem.com.
const TO = 'hi@karmijnsimons.com';
// Sent from ymar.nl, the domain onboarded for Cloudflare Email Sending.
const FROM = { email: 'website@ymar.nl', name: 'Karmijn Simons website' };
const SITE = 'karmijnsimons.com';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Nobody fills in this form within 3 seconds of the page loading.
const MIN_FILL_MS = 3000;
// Must match data-action on the Turnstile widget in src/pages/contact.astro.
const TURNSTILE_ACTION = 'contact';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const clean = (v: FormDataEntryValue | null, max: number) =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

async function handleContact(request: Request, env: Env): Promise<Response> {
  // A few attempts per minute per IP address, so a bot can't keep trying forever.
  if (env.FORM_LIMITER) {
    const { success } = await env.FORM_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' });
    if (!success) {
      console.log('Contact rate limited');
      return json({ ok: false, error: 'Too many messages in a row. Please try again in a minute.' }, 429);
    }
  }

  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return json({ ok: false, error: 'Invalid form data' }, 400);
  }

  // Spam is dropped silently: the bot gets "ok" and learns nothing.
  const spamReason = detectSpam(data);
  if (spamReason) {
    console.log('Contact skipped:', spamReason);
    return json({ ok: true });
  }

  const name = clean(data.get('name'), 200);
  const email = clean(data.get('email'), 320);
  const message = clean(data.get('message'), 10_000);

  if (!message) return json({ ok: false, error: 'Message is required' }, 400);
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'Please enter a valid email address' }, 400);

  // Turnstile: ask Cloudflare whether the token in the form is genuine.
  if (!(await verifyTurnstile(data.get('cf-turnstile-response'), request, env))) {
    return json({ ok: false, error: 'The spam check failed. Please try again.' }, 400);
  }

  const subject = `[${SITE}] New enquiry${name ? ` from ${name}` : ''}`.replace(/[\r\n]+/g, ' ');
  const text = [
    `New enquiry via the contact form on ${SITE}`,
    '',
    `Name: ${name || '(not given)'}`,
    `Email: ${email || '(not given)'}`,
    '',
    'Message:',
    message,
    '',
    '---',
    email ? 'Reply to this email to answer the sender directly.' : 'No email address given, so replying will not reach the sender.',
  ].join('\n');

  try {
    const result = await env.EMAIL.send({
      to: TO,
      from: FROM,
      subject,
      text,
      ...(email ? { replyTo: name ? { email, name } : email } : {}),
    });
    console.log('Contact form sent:', result?.messageId);
    return json({ ok: true });
  } catch (err) {
    const e = err as { code?: string; message?: string };
    console.error('Contact form send failed:', e.code, e.message);
    return json({ ok: false, error: 'Could not send message' }, 502);
  }
}

function detectSpam(data: FormData): string | null {
  // Honeypot: a hidden field that looks like an ordinary website field to bots.
  if (clean(data.get('website'), 200)) return 'honeypot filled';

  // Only the page itself sends elapsed_ms. Without it, something posted straight to /api/contact.
  const elapsed = Number(data.get('elapsed_ms'));
  if (!Number.isFinite(elapsed) || elapsed < MIN_FILL_MS) return `too fast or no page (${data.get('elapsed_ms') ?? 'missing'})`;

  return null;
}

async function verifyTurnstile(token: FormDataEntryValue | null, request: Request, env: Env): Promise<boolean> {
  // Without the secret the form keeps working, so a deploy before setting it breaks nothing.
  if (!env.TURNSTILE_SECRET_KEY) {
    console.warn('Turnstile skipped: TURNSTILE_SECRET_KEY is not set');
    return true;
  }
  if (typeof token !== 'string' || !token || token.length > 2048) {
    console.log('Contact rejected: no valid Turnstile token');
    return false;
  }

  const hostnames = new Set((env.TURNSTILE_HOSTNAMES ?? '').split(',').map((h) => h.trim()).filter(Boolean));
  if (!hostnames.size) {
    console.error('Turnstile: TURNSTILE_HOSTNAMES is empty');
    return false;
  }

  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) body.set('remoteip', ip);

  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.error('Turnstile verify HTTP', response.status);
      return false;
    }
    const result = (await response.json()) as { success?: boolean; action?: string; hostname?: string; 'error-codes'?: string[] };
    // A token from the real form always carries this action. Without it, the token was made outside the form.
    const passed = result.success === true && result.action === TURNSTILE_ACTION && hostnames.has(result.hostname ?? '');
    if (!passed) {
      console.log('Contact rejected: Turnstile failed', JSON.stringify({
        success: result.success,
        errors: result['error-codes'],
        action: result.action,
        hostname: result.hostname,
      }));
    }
    return passed;
  } catch (err) {
    console.error('Turnstile verify failed', err);
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/contact') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      return handleContact(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
