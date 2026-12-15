import crypto from 'node:crypto';

const timeout = Number(process.env.PAYMENT_HTTP_TIMEOUT_MS || 15000);
async function requestJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { message: 'Provider returned a non-JSON response.' }; }
    if (!response.ok) {
      const error = new Error(data.message || data.error_description || `Payment provider returned HTTP ${response.status}`);
      error.providerStatus = response.status;
      throw error;
    }
    return data;
  } finally { clearTimeout(timer); }
}
const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured on the MealFlow server.`);
  return value;
};
const uuid = () => crypto.randomUUID();

let mtnTokenCache = { token: null, expiresAt: 0 };
async function mtnToken() {
  if (mtnTokenCache.token && Date.now() < mtnTokenCache.expiresAt - 60000) return mtnTokenCache.token;
  const base = (process.env.MTN_BASE_URL || 'https://sandbox.momodeveloper.mtn.com').replace(/\/$/, '');
  const credentials = Buffer.from(`${required('MTN_API_USER')}:${required('MTN_API_KEY')}`).toString('base64');
  const data = await requestJson(`${base}/collection/token/`, {
    method: 'POST',
    headers: { Authorization: `Basic ${credentials}`, 'Ocp-Apim-Subscription-Key': required('MTN_COLLECTION_SUBSCRIPTION_KEY') }
  });
  mtnTokenCache = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 };
  return mtnTokenCache.token;
}
async function mtnStart({ amount, phone, reference, callbackUrl }) {
  const base = (process.env.MTN_BASE_URL || 'https://sandbox.momodeveloper.mtn.com').replace(/\/$/, '');
  const id = uuid();
  const token = await mtnToken();
  const msisdn = phone.replace(/\D/g, '');
  const payer = msisdn.startsWith('250') ? msisdn : `250${msisdn}`;
  await requestJson(`${base}/collection/v1_0/requesttopay`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Reference-Id': id,
      'X-Target-Environment': process.env.MTN_TARGET_ENVIRONMENT || 'sandbox',
      'Ocp-Apim-Subscription-Key': required('MTN_COLLECTION_SUBSCRIPTION_KEY'),
      'Content-Type': 'application/json',
      ...(callbackUrl ? { 'X-Callback-Url': callbackUrl } : {})
    },
    body: JSON.stringify({
      amount: String(amount),
      currency: process.env.MTN_CURRENCY || 'RWF',
      externalId: reference,
      payer: { partyIdType: 'MSISDN', partyId: payer },
      payerMessage: 'MealFlow subscription',
      payeeNote: 'MealFlow subscription payment'
    })
  });
  return { providerReference: id, providerStatus: 'PENDING', message: 'Payment request sent. Ask the customer to approve the MTN MoMo prompt.' };
}
async function mtnStatus(reference) {
  const base = (process.env.MTN_BASE_URL || 'https://sandbox.momodeveloper.mtn.com').replace(/\/$/, '');
  const token = await mtnToken();
  return requestJson(`${base}/collection/v1_0/requesttopay/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Target-Environment': process.env.MTN_TARGET_ENVIRONMENT || 'sandbox', 'Ocp-Apim-Subscription-Key': required('MTN_COLLECTION_SUBSCRIPTION_KEY') }
  });
}

let airtelTokenCache = { token: null, expiresAt: 0 };
async function airtelToken() {
  if (airtelTokenCache.token && Date.now() < airtelTokenCache.expiresAt - 60000) return airtelTokenCache.token;
  const base = (process.env.AIRTEL_BASE_URL || 'https://openapiuat.airtel.africa').replace(/\/$/, '');
  const data = await requestJson(`${base}/auth/oauth2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: required('AIRTEL_CLIENT_ID'), client_secret: required('AIRTEL_CLIENT_SECRET'), grant_type: 'client_credentials' })
  });
  airtelTokenCache = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 };
  return airtelTokenCache.token;
}
async function airtelStart({ amount, phone, reference }) {
  const base = (process.env.AIRTEL_BASE_URL || 'https://openapiuat.airtel.africa').replace(/\/$/, '');
  const token = await airtelToken();
  const transactionId = uuid();
  const msisdn = phone.replace(/\D/g, '').replace(/^250/, '');
  await requestJson(`${base}/merchant/v1/payments/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'X-Country': process.env.AIRTEL_COUNTRY || 'RW', 'X-Currency': process.env.AIRTEL_CURRENCY || 'RWF' },
    body: JSON.stringify({
      reference,
      subscriber: { country: process.env.AIRTEL_COUNTRY || 'RW', currency: process.env.AIRTEL_CURRENCY || 'RWF', msisdn },
      transaction: { amount: Number(amount), country: process.env.AIRTEL_COUNTRY || 'RW', currency: process.env.AIRTEL_CURRENCY || 'RWF', id: transactionId }
    })
  });
  return { providerReference: transactionId, providerStatus: 'PENDING', message: 'Payment request sent. Ask the customer to approve the Airtel Money prompt.' };
}
async function airtelStatus(reference) {
  const base = (process.env.AIRTEL_BASE_URL || 'https://openapiuat.airtel.africa').replace(/\/$/, '');
  const token = await airtelToken();
  return requestJson(`${base}/standard/v1/payments/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'X-Country': process.env.AIRTEL_COUNTRY || 'RW', 'X-Currency': process.env.AIRTEL_CURRENCY || 'RWF' }
  });
}
export async function startMobileMoney(provider, details) {
  if (provider === 'mtn_momo') return mtnStart(details);
  if (provider === 'airtel_money') return airtelStart(details);
  throw new Error('Unsupported mobile-money provider.');
}
export async function getMobileMoneyStatus(provider, reference) {
  if (provider === 'mtn_momo') {
    const data = await mtnStatus(reference);
    return { status: String(data.status || 'PENDING').toUpperCase(), raw: data };
  }
  if (provider === 'airtel_money') {
    const data = await airtelStatus(reference);
    const status = data?.data?.transaction?.status || data?.status?.message || data?.status?.code || 'PENDING';
    const normalized = String(status).toUpperCase();
    return { status: normalized.includes('SUCCESS') ? 'SUCCESSFUL' : normalized.includes('FAIL') ? 'FAILED' : 'PENDING', raw: data };
  }
  throw new Error('Unsupported mobile-money provider.');
}
