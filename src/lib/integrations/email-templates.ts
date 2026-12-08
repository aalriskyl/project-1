export interface EmailTemplateContent {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export type OrderLifecycleEventType =
  | 'quote_approved'
  | 'payment_confirmed'
  | 'processing'
  | 'shipped'
  | 'completed'
  | 'cancelled'
  | 'refunded';

export interface OrderLifecycleTemplateInput {
  readonly event: OrderLifecycleEventType;
  readonly displayName: string;
  readonly orderNumber: string;
  readonly totalIdr: number;
  readonly orderUrl: string;
  readonly paymentUrl?: string;
  readonly shippingCourier?: string;
  readonly trackingNumber?: string;
  readonly notes?: string;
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
<body style="margin:0;padding:0;background-color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#fafafa;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background-color:#ffffff;border-radius:12px;border:1px solid #e4e4e7;border-top:4px solid #dc2626;overflow:hidden;">
          <tr>
            <td style="background-color:#ffffff;padding:22px 32px;border-bottom:1px solid #f4f4f5;">
              <span style="font-size:18px;font-weight:800;letter-spacing:0.06em;color:#dc2626;">TSUZUMI JAPAN</span>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 16px 0;font-size:22px;line-height:1.3;font-weight:700;color:#18181b;">${heading}</h1>
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;color:#3f3f46;">${greeting}</p>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#3f3f46;">${intro}</p>
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px 0;">
                <tr>
                  <td align="center" bgcolor="#dc2626" style="border-radius:8px;">
                    <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${buttonLabel}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 16px 0;font-size:13px;line-height:1.6;color:#71717a;">${expiryNote}</p>
              <p style="margin:0 0 8px 0;font-size:13px;line-height:1.5;color:#71717a;">Jika tombol di atas tidak berfungsi, salin dan tempel tautan berikut ke browser Anda:</p>
              <p style="margin:0 0 24px 0;font-size:12px;line-height:1.5;word-break:break-all;color:#b91c1c;"><a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="color:#b91c1c;text-decoration:underline;">${safeUrl}</a></p>
              <hr style="border:none;border-top:1px solid #f4f4f5;margin:24px 0;" />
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

function formatIdr(amount: number): string {
  const rounded = Math.max(0, Math.round(amount));
  return `Rp ${rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

interface OrderCopy {
  readonly subject: string;
  readonly preheader: string;
  readonly heading: string;
  readonly intro: string;
  readonly buttonLabel: string;
  readonly actionUrl: string;
}

function resolveOrderCopy(input: OrderLifecycleTemplateInput): OrderCopy {
  const code = input.orderNumber;
  switch (input.event) {
    case 'quote_approved':
      return {
        subject: `Penawaran pesanan ${code} telah disetujui`,
        preheader: `Penawaran pesanan ${code} siap dibayar.`,
        heading: 'Penawaran pesanan disetujui',
        intro:
          input.paymentUrl !== undefined
            ? `Penawaran untuk pesanan ${code} telah disetujui oleh tim kami. Silakan lanjutkan pembayaran melalui tombol di bawah ini.`
            : `Penawaran untuk pesanan ${code} telah disetujui oleh tim kami. Lihat rincian pesanan Anda melalui tombol di bawah ini.`,
        buttonLabel: input.paymentUrl !== undefined ? 'Bayar Sekarang' : 'Lihat Detail Pesanan',
        actionUrl: input.paymentUrl ?? input.orderUrl,
      };
    case 'payment_confirmed':
      return {
        subject: `Pembayaran pesanan ${code} berhasil dikonfirmasi`,
        preheader: `Terima kasih, pembayaran pesanan ${code} telah kami terima.`,
        heading: 'Pembayaran berhasil dikonfirmasi',
        intro: `Pembayaran untuk pesanan ${code} telah kami terima. Tim kami akan segera memproses pesanan Anda.`,
        buttonLabel: 'Lihat Detail Pesanan',
        actionUrl: input.orderUrl,
      };
    case 'processing':
      return {
        subject: `Pesanan ${code} sedang diproses`,
        preheader: `Pesanan ${code} sedang disiapkan oleh tim Tsuzumi Japan.`,
        heading: 'Pesanan Anda sedang diproses',
        intro: `Pesanan ${code} sedang disiapkan oleh tim gudang kami untuk pengiriman atau pengambilan.`,
        buttonLabel: 'Lihat Detail Pesanan',
        actionUrl: input.orderUrl,
      };
    case 'shipped':
      return {
        subject: `Pesanan ${code} telah dikirim`,
        preheader: `Pesanan ${code} sedang dalam perjalanan.`,
        heading: 'Pesanan Anda telah dikirim',
        intro: `Pesanan ${code} telah diserahkan ke pengiriman dan sedang dalam perjalanan ke alamat Anda.`,
        buttonLabel: 'Lacak Pesanan',
        actionUrl: input.orderUrl,
      };
    case 'completed':
      return {
        subject: `Pesanan ${code} telah selesai`,
        preheader: `Terima kasih telah berbelanja di Tsuzumi Japan.`,
        heading: 'Pesanan telah selesai',
        intro: `Pesanan ${code} telah ditandai selesai. Terima kasih telah mempercayakan kebutuhan mesin Anda kepada Tsuzumi Japan.`,
        buttonLabel: 'Lihat Detail Pesanan',
        actionUrl: input.orderUrl,
      };
    case 'cancelled':
      return {
        subject: `Pesanan ${code} dibatalkan`,
        preheader: `Pesanan ${code} telah dibatalkan.`,
        heading: 'Pesanan dibatalkan',
        intro: `Pesanan ${code} telah dibatalkan. Jika Anda memiliki pertanyaan, silakan hubungi tim dukungan Tsuzumi Japan.`,
        buttonLabel: 'Lihat Detail Pesanan',
        actionUrl: input.orderUrl,
      };
    case 'refunded':
      return {
        subject: `Dana pesanan ${code} telah dikembalikan`,
        preheader: `Pengembalian dana untuk pesanan ${code} telah diproses.`,
        heading: 'Pengembalian dana diproses',
        intro: `Pengembalian dana untuk pesanan ${code} telah diproses. Silakan periksa detail pesanan Anda di bawah ini.`,
        buttonLabel: 'Lihat Detail Pesanan',
        actionUrl: input.orderUrl,
      };
  }
}

export function buildOrderLifecycleTemplate(
  input: OrderLifecycleTemplateInput,
): EmailTemplateContent {
  const copy = resolveOrderCopy(input);
  const formattedTotal = formatIdr(input.totalIdr);

  const detailRows: Array<{ readonly label: string; readonly value: string }> = [
    { label: 'Nomor Pesanan', value: input.orderNumber },
    { label: 'Total Pembayaran', value: formattedTotal },
  ];
  if (input.shippingCourier !== undefined && input.shippingCourier.trim().length > 0) {
    detailRows.push({ label: 'Kurir / Pengiriman', value: input.shippingCourier.trim() });
  }
  if (input.trackingNumber !== undefined && input.trackingNumber.trim().length > 0) {
    detailRows.push({ label: 'Nomor Resi', value: input.trackingNumber.trim() });
  }
  if (input.notes !== undefined && input.notes.trim().length > 0) {
    detailRows.push({ label: 'Catatan', value: input.notes.trim() });
  }

  const textLines = [
    `Halo ${input.displayName},`,
    '',
    copy.intro,
    '',
    ...detailRows.map((row) => `${row.label}: ${row.value}`),
    '',
    `${copy.buttonLabel}: ${copy.actionUrl}`,
    ...(copy.actionUrl !== input.orderUrl ? [`Detail Pesanan: ${input.orderUrl}`] : []),
    '',
    'Email ini dikirim secara otomatis oleh Tsuzumi Japan.',
  ];

  const rowsHtml = detailRows
    .map(
      (row) => `<tr>
                  <td style="padding:10px 14px;font-size:13px;color:#71717a;border-bottom:1px solid #fee2e2;width:40%;">${escapeHtml(row.label)}</td>
                  <td style="padding:10px 14px;font-size:13px;font-weight:600;color:#18181b;border-bottom:1px solid #fee2e2;">${escapeHtml(row.value)}</td>
                </tr>`,
    )
    .join('\n');

  const preheader = escapeHtml(copy.preheader);
  const heading = escapeHtml(copy.heading);
  const greeting = escapeHtml(`Halo ${input.displayName},`);
  const intro = escapeHtml(copy.intro);
  const buttonLabel = escapeHtml(copy.buttonLabel);
  const safeActionUrl = escapeHtml(copy.actionUrl);

  const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${heading}</title>
</head>
<body style="margin:0;padding:0;background-color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#fafafa;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background-color:#ffffff;border-radius:12px;border:1px solid #e4e4e7;border-top:4px solid #dc2626;overflow:hidden;">
          <tr>
            <td style="background-color:#ffffff;padding:22px 32px;border-bottom:1px solid #f4f4f5;">
              <span style="font-size:18px;font-weight:800;letter-spacing:0.06em;color:#dc2626;">TSUZUMI JAPAN</span>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 16px 0;font-size:22px;line-height:1.3;font-weight:700;color:#18181b;">${heading}</h1>
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;color:#3f3f46;">${greeting}</p>
              <p style="margin:0 0 20px 0;font-size:15px;line-height:1.6;color:#3f3f46;">${intro}</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px 0;background-color:#fef2f2;border:1px solid #fecaca;border-radius:8px;overflow:hidden;">
                ${rowsHtml}
              </table>
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px 0;">
                <tr>
                  <td align="center" bgcolor="#dc2626" style="border-radius:8px;">
                    <a href="${safeActionUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${buttonLabel}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 8px 0;font-size:13px;line-height:1.5;color:#71717a;">Jika tombol di atas tidak berfungsi, salin dan tempel tautan berikut ke browser Anda:</p>
              <p style="margin:0 0 24px 0;font-size:12px;line-height:1.5;word-break:break-all;color:#b91c1c;"><a href="${safeActionUrl}" target="_blank" rel="noopener noreferrer" style="color:#b91c1c;text-decoration:underline;">${safeActionUrl}</a></p>
              <hr style="border:none;border-top:1px solid #f4f4f5;margin:24px 0;" />
              <p style="margin:0;font-size:12px;line-height:1.6;color:#a1a1aa;">Email ini dikirim secara otomatis terkait status pesanan Anda di Tsuzumi Japan.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return {
    subject: copy.subject,
    text: textLines.join('\n'),
    html,
  };
}
