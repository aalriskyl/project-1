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
<html lang="id">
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
              <p style="margin:0 0 8px 0;font-size:13px;line-height:1.5;color:#71717a;">Jika tombol di atas tidak berfungsi, salin dan tempel tautan berikut ke browser Anda:</p>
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
  const expiryLabel = `${input.expiresInHours} jam`;
  return {
    subject: 'Verifikasi alamat email Tsuzumi Japan Anda',
    text: [
      `Halo ${input.displayName},`,
      '',
      'Selamat datang di Tsuzumi Japan! Silakan konfirmasi alamat email Anda untuk mengaktifkan akun:',
      input.verifyUrl,
      '',
      `Tautan verifikasi ini berlaku selama ${expiryLabel}.`,
      '',
      'Jika Anda tidak merasa membuat akun, Anda dapat mengabaikan email ini.',
    ].join('\n'),
    html: renderActionEmailHtml({
      preheader: 'Konfirmasi alamat email Anda untuk mengaktifkan akun Tsuzumi Japan.',
      heading: 'Verifikasi alamat email Anda',
      greeting: `Halo ${input.displayName},`,
      intro:
        'Terima kasih telah mendaftar di Tsuzumi Japan. Klik tombol di bawah ini untuk memverifikasi alamat email dan mengaktifkan akun Anda.',
      buttonLabel: 'Verifikasi Email',
      actionUrl: input.verifyUrl,
      expiryNote: `Tautan verifikasi ini berlaku selama ${expiryLabel}.`,
      footerNote:
        'Jika Anda tidak merasa membuat akun Tsuzumi Japan, Anda dapat mengabaikan email ini.',
    }),
  };
}

export function buildPasswordResetTemplate(input: {
  readonly displayName: string;
  readonly resetUrl: string;
  readonly expiresInMinutes: number;
}): EmailTemplateContent {
  const expiryLabel = `${input.expiresInMinutes} menit`;
  return {
    subject: 'Reset kata sandi akun Tsuzumi Japan Anda',
    text: [
      `Halo ${input.displayName},`,
      '',
      `Gunakan tautan di bawah ini untuk mengatur ulang kata sandi Anda (berlaku selama ${expiryLabel}):`,
      input.resetUrl,
      '',
      'Jika Anda tidak meminta pengaturan ulang kata sandi, Anda dapat mengabaikan email ini.',
    ].join('\n'),
    html: renderActionEmailHtml({
      preheader: 'Atur ulang kata sandi akun Tsuzumi Japan Anda.',
      heading: 'Atur ulang kata sandi',
      greeting: `Halo ${input.displayName},`,
      intro:
        'Kami menerima permintaan untuk mengatur ulang kata sandi akun Tsuzumi Japan Anda. Klik tombol di bawah ini untuk membuat kata sandi baru.',
      buttonLabel: 'Reset Kata Sandi',
      actionUrl: input.resetUrl,
      expiryNote: `Tautan pengaturan ulang kata sandi ini berlaku selama ${expiryLabel}.`,
      footerNote:
        'Jika Anda tidak meminta pengaturan ulang kata sandi, Anda dapat mengabaikan email ini.',
    }),
  };
}
