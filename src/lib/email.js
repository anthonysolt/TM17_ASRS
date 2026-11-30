/**
 * ============================================================================
 * EMAIL UTILITY — src/lib/email.js
 * ============================================================================
 * Sends transactional emails via SMTP with Nodemailer.
 *
 * Production (Amazon SES SMTP interface):
 *      SMTP_HOST=email-smtp.<region>.amazonaws.com
 *      SMTP_PORT=587
 *      SMTP_USER=<SES SMTP username>
 *      SMTP_PASS=<SES SMTP password>
 *      SMTP_FROM="ASRS System" <noreply@your-verified-domain>
 *      APP_URL=https://your-public-hostname
 *
 * Development (Mailtrap sandbox) still works with the older names:
 *      MAILTRAP_HOST, MAILTRAP_PORT, MAILTRAP_USER, MAILTRAP_PASS
 * ============================================================================
 */

import nodemailer from 'nodemailer';

const env = process.env;
// 587 (STARTTLS) is the SES SMTP port; 2525 is Mailtrap's sandbox port.
const SMTP_PORT = Number(env.SMTP_PORT || env.MAILTRAP_PORT) || (env.SMTP_HOST ? 587 : 2525);

const transporter = nodemailer.createTransport({
  host: env.SMTP_HOST || env.MAILTRAP_HOST || 'sandbox.smtp.mailtrap.io',
  port: SMTP_PORT,
  // Port 465 is TLS from the start; other ports upgrade with STARTTLS, which
  // is required (not optional) in production.
  secure: SMTP_PORT === 465,
  requireTLS: env.NODE_ENV === 'production',
  auth: {
    user: env.SMTP_USER || env.MAILTRAP_USER,
    pass: env.SMTP_PASS || env.MAILTRAP_PASS,
  },
});

const FROM_ADDRESS = env.SMTP_FROM || '"ASRS System" <noreply@asrssuccess.org>';

/**
 * The public base URL used in email links. In production it must be set to
 * a real https address: a missing APP_URL would send localhost links.
 */
export function getAppUrl(environment = env) {
  const raw = String(environment.APP_URL || '').trim().replace(/\/+$/, '');
  if (environment.NODE_ENV === 'production') {
    if (!/^https:\/\//i.test(raw) || /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(raw)) {
      throw new Error('APP_URL must be set to the public https:// address of the app to send email links.');
    }
    return raw;
  }
  return raw || 'http://localhost:3000';
}

/** Escapes text for HTML email bodies (names are user-supplied). */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One-line plain text: no line breaks, so a name can't add lines to the email. */
function plainText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function verifyUrlFor(token) {
  return `${getAppUrl()}/verify?token=${encodeURIComponent(token)}`;
}

// ── Send verification email (self-signup flow) ───────────────────────────────
// User signed up themselves. Email asks them to verify their address.
export async function sendSignupVerificationEmail({ to, firstName, token }) {
  const verifyUrl = verifyUrlFor(token);
  const nameHtml = escapeHtml(plainText(firstName));
  const urlHtml = escapeHtml(verifyUrl);

  await transporter.sendMail({
    from: FROM_ADDRESS,
    to,
    subject: 'Verify your ASRS account',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #333;">
        <h2 style="color: #1a4a8a;">Welcome to ASRS, ${nameHtml}!</h2>
        <p>Thanks for signing up. Before you can log in, please verify your email address by clicking the button below.</p>
        <p style="text-align: center; margin: 32px 0;">
          <a href="${urlHtml}"
             style="background: #1a4a8a; color: white; padding: 12px 28px; border-radius: 6px;
                    text-decoration: none; font-weight: bold; display: inline-block;">
            Verify Email &amp; Set Password
          </a>
        </p>
        <p style="color: #666; font-size: 0.9rem;">
          Or copy this link into your browser:<br/>
          <a href="${urlHtml}" style="color: #1a4a8a;">${urlHtml}</a>
        </p>
        <p style="color: #666; font-size: 0.9rem;">This link expires in 24 hours. If you didn't sign up for ASRS, you can safely ignore this email.</p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;"/>
        <p style="color: #aaa; font-size: 0.8rem;">ASRS Initiatives Reporting System</p>
      </div>
    `,
    text: `Welcome to ASRS, ${plainText(firstName)}!\n\nVerify your email and set your password here:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
  });
}

// ── Send admin-created user invitation email ─────────────────────────────────
// Admin created an account for this person. Email invites them to set a password.
export async function sendAdminInviteEmail({ to, firstName, role, token }) {
  const verifyUrl = verifyUrlFor(token);
  const roleLabel = role === 'admin' ? 'Administrator' : 'Staff';
  const nameHtml = escapeHtml(plainText(firstName));
  const urlHtml = escapeHtml(verifyUrl);

  await transporter.sendMail({
    from: FROM_ADDRESS,
    to,
    subject: 'You\'ve been added to ASRS — set up your account',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #333;">
        <h2 style="color: #1a4a8a;">You've been added to ASRS</h2>
        <p>Hi ${nameHtml},</p>
        <p>An administrator has created an account for you on the ASRS Initiatives Reporting System with the <strong>${escapeHtml(roleLabel)}</strong> role.</p>
        <p>Click the button below to verify this is your email and set your password.</p>
        <p style="text-align: center; margin: 32px 0;">
          <a href="${urlHtml}"
             style="background: #1a4a8a; color: white; padding: 12px 28px; border-radius: 6px;
                    text-decoration: none; font-weight: bold; display: inline-block;">
            Set Up My Account
          </a>
        </p>
        <p style="color: #666; font-size: 0.9rem;">
          Or copy this link into your browser:<br/>
          <a href="${urlHtml}" style="color: #1a4a8a;">${urlHtml}</a>
        </p>
        <p style="color: #666; font-size: 0.9rem;">This link expires in 24 hours. If you weren't expecting this, please ignore this email or contact your ASRS administrator.</p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;"/>
        <p style="color: #aaa; font-size: 0.8rem;">ASRS Initiatives Reporting System</p>
      </div>
    `,
    text: `Hi ${plainText(firstName)},\n\nAn administrator has created a ${roleLabel} account for you on ASRS.\n\nSet up your account here:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
  });
}
