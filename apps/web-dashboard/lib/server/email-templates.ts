/**
 * MobileCloud-branded OTP emails.
 *
 * Every message ships as both plain text and HTML. The HTML is a small,
 * table-based layout so it renders in Gmail, Outlook and Apple Mail without
 * a media-query engine, and it carries no remote assets: no tracking pixels,
 * no logo URL, nothing that phones home when a user opens the mail.
 *
 * Templates receive the verification code as digits only and render it in
 * large spaced groups. Nothing here is ever logged, and no template ever
 * contains a link whose click would do anything: the code is the credential.
 */

export type BrandedEmail = {
  subject: string;
  text: string;
  html: string;
};

const BRAND = "MobileCloud";
const ACCENT = "#3b82f6";
const INK = "#18181b";
const MUTED = "#52525b";
const LINE = "#e4e4e7";
const SURFACE = "#f4f4f5";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** "123456" -> "123 456", so a six digit code reads as two groups. */
function spaced(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, "$1 ");
}

type TemplateInput = {
  code: string;
  ttlMinutes: number;
  /** One sentence that says why the code arrived. */
  reason: string;
  /** The closing security note; the reset template warns about unexpected requests. */
  securityNote: string;
};

function layout(input: TemplateInput): { subject: string; text: string; html: string } {
  const code = spaced(input.code);
  const subject = `${BRAND} verification code: ${code}`;
  const text = [
    `${BRAND}`,
    "",
    input.reason,
    "",
    `Your verification code: ${input.code}`,
    "",
    `This code expires in ${input.ttlMinutes} minutes and can be used once.`,
    "",
    input.securityNote,
    "",
    "If the buttons or formatting look off, this message is also available as plain text.",
  ].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${SURFACE};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};padding:32px 16px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid ${LINE};border-radius:12px;">
  <tr><td style="padding:28px 32px 8px 32px;">
    <div style="font-size:20px;font-weight:700;color:${INK};letter-spacing:-0.02em;">Mobile<span style="color:${ACCENT};">Cloud</span></div>
  </td></tr>
  <tr><td style="padding:8px 32px 0 32px;">
    <p style="margin:0 0 16px 0;font-size:15px;line-height:1.5;color:${INK};">${escapeHtml(input.reason)}</p>
    <p style="margin:0 0 20px 0;font-size:13px;line-height:1.5;color:${MUTED};">Enter this code in the MobileCloud console:</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center" style="background:${SURFACE};border:1px solid ${LINE};border-radius:10px;padding:18px 12px;">
        <span style="font-size:32px;font-weight:700;letter-spacing:8px;color:${INK};font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;">${escapeHtml(code)}</span>
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;line-height:1.5;color:${MUTED};">The code expires in <strong style="color:${INK};">${input.ttlMinutes} minutes</strong> and works once.</p>
  </td></tr>
  <tr><td style="padding:20px 32px 4px 32px;">
    <div style="border-top:1px solid ${LINE};"></div>
  </td></tr>
  <tr><td style="padding:12px 32px 28px 32px;">
    <p style="margin:0;font-size:12px;line-height:1.6;color:${MUTED};">${escapeHtml(input.securityNote)}</p>
  </td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;">
  <tr><td style="padding:12px 32px 0 32px;">
    <p style="margin:0;font-size:11px;line-height:1.5;color:#a1a1aa;text-align:center;">This message was sent by a MobileCloud control plane you have an account on. Did not expect it? Nothing else will arrive from this address.</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  return { subject, text, html };
}

/** The email a new account receives when it must prove its address. */
export function verificationEmail(code: string, ttlMinutes: number): BrandedEmail {
  return layout({
    code,
    ttlMinutes,
    reason: "Welcome to MobileCloud. Confirm this email address to activate your account.",
    securityNote:
      "If you did not create a MobileCloud account, you can ignore this message: the code expires unused and no account will be verified.",
  });
}

/** The email that lets the holder of the mailbox set a new password. */
export function passwordResetEmail(code: string, ttlMinutes: number): BrandedEmail {
  return layout({
    code,
    ttlMinutes,
    reason: "A request was made to reset the password for this account.",
    securityNote:
      "Security note: this code resets your MobileCloud password. If you did not request a password reset, ignore this message and your password stays unchanged — never share this code with anyone, including someone claiming to be MobileCloud support.",
  });
}

/** The email an invited collaborator receives when invited to a workspace team. */
export function teamInviteEmail(input: {
  inviteeName: string;
  inviterName: string;
  role: string;
  inviteCode: string;
  consoleUrl: string | null;
}): BrandedEmail {
  const cleanUrl = input.consoleUrl?.trim() || null;
  const subject = `${BRAND} workspace invitation (${input.role})`;
  const text = [
    `${BRAND}`,
    "",
    `Hello ${input.inviteeName},`,
    "",
    `${input.inviterName} invited you to join their MobileCloud workspace as a ${input.role}.`,
    ...(cleanUrl ? ["", `Sign in or register with this email address at: ${cleanUrl}`] : []),
    `Invitation reference: ${input.inviteCode}`,
    "",
    "If you were not expecting this invitation, you can safely ignore this message.",
  ].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${SURFACE};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};padding:32px 16px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid ${LINE};border-radius:12px;">
  <tr><td style="padding:28px 32px 8px 32px;">
    <div style="font-size:20px;font-weight:700;color:${INK};letter-spacing:-0.02em;">Mobile<span style="color:${ACCENT};">Cloud</span></div>
  </td></tr>
  <tr><td style="padding:8px 32px 24px 32px;">
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.5;color:${INK};">Hello ${escapeHtml(input.inviteeName)},</p>
    <p style="margin:0 0 16px 0;font-size:14px;line-height:1.5;color:${MUTED};">${escapeHtml(input.inviterName)} invited you to collaborate on MobileCloud with the <strong style="color:${INK};">${escapeHtml(input.role)}</strong> role.</p>
    ${cleanUrl ? `<p style="margin:0 0 16px 0;font-size:13px;"><a href="${escapeHtml(cleanUrl)}" style="color:${ACCENT};">Open MobileCloud Console</a></p>` : ""}
    <p style="margin:0;font-size:12px;color:${MUTED};">Invitation code: <code>${escapeHtml(input.inviteCode)}</code></p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  return { subject, text, html };
}
