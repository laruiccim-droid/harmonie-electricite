// ═══════════════════════════════════════════════════════════════
//  Cloudflare Worker — send-email-harmonie
//  Routes :
//    POST /           → envoyer un email (PDF en pièce jointe) via Gmail OAuth2
//    POST /send-reset → envoyer un email de réinitialisation de mot de passe
//    POST /notify-signature   → notifier Mathieu qu'un contrat a été signé
//    POST /notify-espace-syndic → notifier Mathieu d'une publication espace syndic
// ═══════════════════════════════════════════════════════════════

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

async function getAccessToken(refreshToken, clientId, clientSecret) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data = await r.json();
  if (!data.access_token) throw new Error('Token OAuth invalide : ' + JSON.stringify(data));
  return data.access_token;
}

function buildEmailRaw({ to, subject, bodyText, bodyHtml, pdfBase64, pdfFilename, attachments }) {
  const outerBoundary = 'outer_' + Math.random().toString(36).slice(2);
  const altBoundary  = 'alt_'   + Math.random().toString(36).slice(2);

  const lines = [
    'MIME-Version: 1.0',
    'To: ' + to,
    'Subject: =?UTF-8?B?' + btoa(unescape(encodeURIComponent(subject))) + '?=',
    'Content-Type: multipart/mixed; boundary="' + outerBoundary + '"',
    '',
  ];

  if (bodyHtml) {
    lines.push(
      '--' + outerBoundary,
      'Content-Type: multipart/alternative; boundary="' + altBoundary + '"',
      '',
      '--' + altBoundary,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      btoa(unescape(encodeURIComponent(bodyText || ''))),
      '--' + altBoundary,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      btoa(unescape(encodeURIComponent(bodyHtml))),
      '--' + altBoundary + '--',
    );
  } else {
    lines.push(
      '--' + outerBoundary,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      btoa(unescape(encodeURIComponent(bodyText || ''))),
    );
  }

  // Pièces jointes : tableau attachments OU rétrocompat pdfBase64/pdfFilename
  const allAttachments = Array.isArray(attachments) ? attachments : [];
  if (pdfBase64 && pdfFilename) allAttachments.push({ base64: pdfBase64, filename: pdfFilename });
  for (const att of allAttachments) {
    if (!att.base64 || !att.filename) continue;
    const safeName = att.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    lines.push(
      '--' + outerBoundary,
      'Content-Type: application/pdf; name="' + safeName + '"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="' + safeName + '"',
      '',
      att.base64,
    );
  }

  lines.push('--' + outerBoundary + '--');
  const raw = lines.join('\r\n');
  return btoa(unescape(encodeURIComponent(raw)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sendGmail(accessToken, emailRaw) {
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw: emailRaw }),
  });
  if (!r.ok) {
    const err = await r.text();
    throw new Error('Gmail API error ' + r.status + ': ' + err);
  }
  return await r.json();
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // ── Route : notification signature contrat ──────────────
    if (path === '/notify-signature') {
      try {
        const body = await request.json();
        const { type, numero, client, signataire, date, dateHeure, token, clientEmail, pdfBase64, notifierFacture } = body;
        const mathieuEmail = env.MATHIEU_EMAIL || 'contact@harmonie-electricite.com';
        const pdfFilename = 'Contrat_' + (numero || token || 'HE') + '_signe.pdf';

        if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN) {
          const accessToken = await getAccessToken(env.GMAIL_REFRESH_TOKEN, env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);

          // 1. Notification à Mathieu (avec PDF en pièce jointe + mention facturation si demandé)
          const subjectMathieu = '[Harmonie] Contrat ' + (numero || '') + ' signé — ' + (client || '');
          const bodyTextMathieu = [
            'Bonjour Mathieu,',
            '',
            'Le contrat d\'entretien N° ' + (numero || '?') + ' vient d\'être signé.',
            '',
            'Client : ' + (client || '—'),
            'Signataire : ' + (signataire || '—'),
            'Date : ' + (dateHeure || date || new Date().toLocaleDateString('fr-FR')),
            '',
            notifierFacture ? '⚠️ ACTION REQUISE : Merci d\'établir la facture correspondante.' : '',
            '',
            'Le contrat signé est joint à cet email.',
            '',
            'Cordialement,',
            'Harmonie Électricité — Application métier',
          ].filter(l => l !== undefined).join('\n');
          const rawMathieu = buildEmailRaw({
            to: mathieuEmail,
            subject: subjectMathieu,
            bodyText: bodyTextMathieu,
            pdfBase64: pdfBase64 || null,
            pdfFilename: pdfBase64 ? pdfFilename : null,
          });
          await sendGmail(accessToken, rawMathieu);

          // 2. Email de confirmation au client avec le contrat signé en pièce jointe
          if (clientEmail) {
            const subjectClient = 'Votre contrat de maintenance Harmonie Électricité — signé';
            const bodyHtmlClient = [
              '<p>Bonjour,</p>',
              '<p>Nous confirmons la signature de votre contrat de maintenance électrique N°&nbsp;<strong>' + (numero || '?') + '</strong>.</p>',
              '<p><strong>Signataire :</strong> ' + (signataire || '—') + '<br>',
              '<strong>Date :</strong> ' + (dateHeure || date || '') + '</p>',
              pdfBase64 ? '<p>Le contrat signé par les deux parties est joint à cet email en pièce jointe.</p>' : '',
              '<p>Cordialement,<br><strong>Harmonie Électricité</strong><br>225 Chemin des Bochets — Chambéry<br>contact@harmonie-electricite.com</p>',
            ].join('');
            const bodyTextClient = 'Bonjour,\n\nNous confirmons la signature de votre contrat N° ' + (numero || '?') + '.\n\nSignataire : ' + (signataire || '—') + '\nDate : ' + (dateHeure || date || '') + '\n\nLe contrat signé est joint à cet email.\n\nCordialement,\nHarmonie Électricité';
            const rawClient = buildEmailRaw({
              to: clientEmail,
              subject: subjectClient,
              bodyText: bodyTextClient,
              bodyHtml: bodyHtmlClient,
              pdfBase64: pdfBase64 || null,
              pdfFilename: pdfBase64 ? pdfFilename : null,
            });
            await sendGmail(accessToken, rawClient);
          }
        }

        return json({ success: true });
      } catch (e) {
        return json({ success: false, error: e.message }, 500);
      }
    }

    // ── Route : notification publication espace syndic ──────
    if (path === '/notify-espace-syndic') {
      try {
        const body = await request.json();
        const { numero, client, email_syndic, date } = body;
        const mathieuEmail = env.MATHIEU_EMAIL || 'contact@harmonie-electricite.com';

        if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN) {
          const accessToken = await getAccessToken(env.GMAIL_REFRESH_TOKEN, env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
          const subject = '[Harmonie] Dossier publié espace syndic — ' + (client || '') + ' N° ' + (numero || '');
          const bodyText = [
            'Bonjour Mathieu,',
            '',
            'Le dossier du contrat N° ' + (numero || '?') + ' a été publié dans l\'espace syndic.',
            '',
            'Client : ' + (client || '—'),
            'Email syndic : ' + (email_syndic || '—'),
            'Date : ' + (date || new Date().toLocaleDateString('fr-FR')),
            '',
            'Le gestionnaire peut maintenant accéder au contrat depuis son espace.',
            '',
            'Cordialement,',
            'Harmonie Électricité — Application métier',
          ].join('\n');
          const raw = buildEmailRaw({ to: mathieuEmail, subject, bodyText });
          await sendGmail(accessToken, raw);
        }

        return json({ success: true });
      } catch (e) {
        return json({ success: false, error: e.message }, 500);
      }
    }

    // ── Route : envoi reset password ────────────────────────
    if (path === '/send-reset') {
      try {
        const body = await request.json();
        const { refresh_token, to, subject, bodyText } = body;
        if (!refresh_token || !to) return json({ error: 'Paramètres manquants' }, 400);
        const accessToken = await getAccessToken(refresh_token, env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
        const raw = buildEmailRaw({ to, subject: subject || 'Réinitialisation', bodyText: bodyText || '' });
        const result = await sendGmail(accessToken, raw);
        return json({ success: true, messageId: result.id });
      } catch (e) {
        return json({ success: false, error: e.message }, 500);
      }
    }

    // ── Route par défaut : envoi email avec PDF ──────────────
    try {
      const body = await request.json();
      const { refresh_token, to, subject, bodyText, bodyHtml, pdfBase64, pdfFilename, attachments } = body;
      if (!refresh_token || !to) return json({ error: 'Paramètres manquants' }, 400);
      const accessToken = await getAccessToken(refresh_token, env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
      const raw = buildEmailRaw({ to, subject: subject || 'Document Harmonie Électricité', bodyText: bodyText || '', bodyHtml, pdfBase64, pdfFilename, attachments });
      const result = await sendGmail(accessToken, raw);
      return json({ success: true, messageId: result.id });
    } catch (e) {
      return json({ success: false, error: e.message }, 500);
    }
  },
};
