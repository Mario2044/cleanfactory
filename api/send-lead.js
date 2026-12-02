const { randomUUID } = require('node:crypto');

// CRM receives only parameters already present in the submitted page URL.
function attributionFrom(pageUrl) {
  const a = {};
  try {
    const u = new URL(pageUrl);
    if (!['http:', 'https:'].includes(u.protocol)) return a;
    const p = u.searchParams;
    const get = k => (p.get(k) || '').slice(0, 1000);
    const id = v => /^\d{5,30}$/.test(v || '') ? v : '';
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'placement', 'fbclid', 'gclid']) a[k] = get(k);
    a.campaign_id = id(get('campaign_id')) || id(get('utm_id')) || id(a.utm_campaign) || id(get('gad_campaignid'));
    a.adset_id = id(get('adset_id')) || id(a.utm_term);
    a.ad_id = id(get('ad_id')) || id(a.utm_content);
    a.site_source = get('site_source') || get('site_source_name');
    a.landing_page = (u.origin + u.pathname).slice(0, 2000);
    // Google auto-tagging may arrive without manual UTMs.
    if (a.gclid && !a.utm_source && !a.utm_medium) {
      a.utm_source = 'google';
      a.utm_medium = 'cpc';
    }
  } catch (_) { /* Missing/malformed page URL: do not invent attribution. */ }
  return a;
}

async function sendCRM(data, leadId) {
  const url = process.env.CRM_WEBHOOK_URL;
  const secret = process.env.CRM_WEBHOOK_SECRET;
  if (!url || !secret) {
    console.warn('CRM diagnostic: missing configuration');
    return false;
  }
  const clean = (v, max) => String(v ?? '').slice(0, max);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        secret,
        lead_id: leadId,
        name: clean(data.name, 200),
        phone: clean(data.phone, 100),
        service: clean(data.service, 500),
        object_type: clean(data.object || data.object_type, 500),
        comment: clean(data.comment || data.message, 2000),
        attribution: attributionFrom(data.page_url)
      }),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000)
    });
    let result;
    try { result = await response.json(); } catch (_) { result = null; }
    const ok = response.ok && result?.ok === true && result?.lead_id === leadId;
    const codes = ['INVALID_REQUEST', 'UNAUTHORIZED', 'INVALID_LEAD', 'BUSY', 'CAPACITY_REACHED', 'INTERNAL_ERROR'];
    console.log('CRM diagnostic:', JSON.stringify({ http: response.status, ok, code: codes.includes(result?.code) ? result.code : null }));
    return ok;
  } catch (error) {
    console.warn('CRM delivery exception:', ['TimeoutError', 'AbortError'].includes(error?.name) ? 'TIMEOUT' : 'REQUEST_FAILED');
    return false;
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const data = req.body;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return res.status(400).json({ success: false, message: 'Invalid request' });
    }

    const name = data.name || 'Не вказано';
    const phone = data.phone || 'Не вказано';
    const service = data.service || 'Не вказано';
    const objectType = data.object || data.object_type || 'Не вказано';
    const comment = data.comment || data.message || 'Без коментаря';
    const pageUrl = data.page_url || 'Не вказано';

    const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
    const telegramChatId = process.env.TELEGRAM_GROUP_CHAT_ID || process.env.TELEGRAM_CHAT_ID;

    if (!telegramBotToken || !telegramChatId) {
      return res.status(500).json({ success: false, message: 'Missing environment variables' });
    }

    // Preserve the production Telegram recipient and message exactly.
    const telegramMessage = `
🧼 Нова заявка Clean Factory

👤 Імʼя: ${name}
📞 Телефон: ${phone}
🧽 Послуга: ${service}
🏠 Тип обʼєкта: ${objectType}
💬 Коментар: ${comment}

🌐 Сторінка: ${pageUrl}
    `.trim();

    const leadId = randomUUID();
    // Independent deliveries. CRM failure must not block a working Telegram path.
    const sendTelegram = async () => {
      try {
        const response = await fetch(
          `https://api.telegram.org/bot${telegramBotToken}/sendMessage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: telegramChatId, text: telegramMessage }),
            signal: AbortSignal.timeout(10000)
          }
        );
        const result = await response.json();
        return response.ok && result.ok === true;
      } catch (_) {
        return false;
      }
    };
    const [telegramOk, crmOk] = await Promise.all([sendTelegram(), sendCRM(data, leadId)]);
    console.log('Lead delivery:', JSON.stringify({ lead_id: leadId, telegram: telegramOk, crm: crmOk }));

    // Keep the original Telegram-based success contract for existing forms.
    if (!telegramOk) {
      return res.status(500).json({ success: false, message: 'Telegram send failed' });
    }
    return res.status(200).json({ success: true, telegram: true });
  } catch (_) {
    return res.status(500).json({ success: false, message: 'Lead delivery failed' });
  }
};
