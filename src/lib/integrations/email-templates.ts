export interface EmailTemplateContent {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderActionEmailHtml(params: {
  readonly preheader: string;
  readonly heading: string;
  readonly greeting: string;
  readonly intro: string;
  readonly buttonLabel: string;
  readonly actionUrl: string;
  readonly expiryNote: string;
  readonly footerNote: string;
}): string {
  const preheader = escapeHtml(params.preheader);
  const heading = escapeHtml(params.heading);
  const greeting = escapeHtml(params.greeting);
  const intro = escapeHtml(params.intro);
  const buttonLabel = escapeHtml(params.buttonLabel);
  const safeUrl = escapeHtml(params.actionUrl);
  const expiryNote = escapeHtml(params.expiryNote);
  const footerNote = escapeHtml(params.footerNote);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${heading}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f4f4f5;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background-color:#ffffff;border-radius:12px;border:1px solid #e4e4e7;overflow:hidden;">
          <tr>
            <td style="background-color:#0f172a;padding:24px 32px;">
              <span style="font-size:18px;font-weight:700;letter-spacing:0.04em;color:#ffffff;">TSUZUMI JAPAN</span>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 16px 0;font-size:22px;line-height:1.3;font-weight:700;color:#0f172a;">${heading}</h1>
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;color:#3f3f46;">${greeting}</p>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#3f3f46;">${intro}</p>
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px 0;">
                <tr>
                  <td align="center" bgcolor="#0f172a" style="border-radius:8px;">
                    <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${buttonLabel}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 16px 0;font-size:13px;line-height:1.6;color:#71717a;">${expiryNote}</p>
              <p style="margin:0 0 8px 0;font-size:13px;line-height:1.5;color:#71717a;">If the button above doesn't work, copy and paste this link into your browser:</p>
              <p style="margin:0 0 24px 0;font-size:12px;line-height:1.5;word-break:break-all;color:#2563eb;"><a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;text-decoration:underline;">${safeUrl}</a></p>
              <hr style="border:none;border-top:1px solid #e4e4e7;margin:24px 0;" />
              <p style="margin:0;font-size:12px;line-height:1.6;color:#a1a1aa;">${footerNote}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function buildEmailVerificationTemplate(input: {
  readonly displayName: string;
  readonly verifyUrl: string;
  readonly expiresInHours: number;
}): EmailTemplateContent {
  const expiryLabel = input.expiresInHours === 1 ? '1 hour' : `${input.expiresInHours} hours`;
  return {
    subject: 'Verify your Tsuzumi Japan email address',
    text: [
      `Hello ${input.displayName},`,
      '',
      'Welcome to Tsuzumi Japan! Please confirm your email address to activate your account:',
      input.verifyUrl,
      '',
      `This verification link expires in ${expiryLabel}.`,
      '',
      'If you did not create an account, you can safely ignore this email.',
    ].join('\n'),
    html: renderActionEmailHtml({
      preheader: 'Confirm your email address to activate your Tsuzumi Japan account.',
      heading: 'Verify your email address',
      greeting: `Hello ${input.displayName},`,
      intro:
        'Thank you for registering with Tsuzumi Japan. Click the button below to verify your email address and activate your account.',
      buttonLabel: 'Verify Email Address',
      actionUrl: input.verifyUrl,
      expiryNote: `This verification link is valid for ${expiryLabel}.`,
      footerNote:
        'If you did not create a Tsuzumi Japan account, you can safely ignore this email.',
    }),
  };
}

export function buildPasswordResetTemplate(input: {
  readonly displayName: string;
  readonly resetUrl: string;
  readonly expiresInMinutes: number;
}): EmailTemplateContent {
  const expiryLabel =
    input.expiresInMinutes === 1 ? '1 minute' : `${input.expiresInMinutes} minutes`;
  return {
    subject: 'Reset your Tsuzumi Japan password',
    text: [
      `Hello ${input.displayName},`,
      '',
      `Use the link below to reset your password (valid for ${expiryLabel}):`,
      input.resetUrl,
      '',
      'If you did not request this, you can safely ignore this email.',
    ].join('\n'),
    html: renderActionEmailHtml({
      preheader: 'Reset your Tsuzumi Japan account password.',
      heading: 'Reset your password',
      greeting: `Hello ${input.displayName},`,
      intro:
        'We received a request to reset your Tsuzumi Japan password. Click the button below to choose a new password.',
      buttonLabel: 'Reset Password',
      actionUrl: input.resetUrl,
      expiryNote: `This password reset link is valid for ${expiryLabel}.`,
      footerNote: 'If you did not request a password reset, you can safely ignore this email.',
    }),
  };
}
