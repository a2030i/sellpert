/**
 * noon-connect
 * ─────────────────────────────────────────────────────────────────────────────
 * Connects a Noon seller project to one Sellpert selling account.
 *
 *   status       → safe connection metadata for the merchant workspace
 *   connect_key  → verifies a Noon service-account key file (login + list of
 *                  exportable reports), then stores it encrypted
 *   disconnect   → removes the stored credential for the selected account
 *
 * The key file never returns to the browser after upload and is never logged.
 * Sellpert reads reports only; it never calls Noon write endpoints.
 * This function does not sync orders or financial data.
 */

import { createClient } from 'npm:@supabase/supabase-js@2.104.0'
import { encryptCredentialPayload } from '../_shared/credentialVault.ts'
import { loadAmazonCaller } from '../_shared/amazonActor.ts'
import { authorizeMarketplaceWorkspace } from '../_shared/marketplaceAccountActor.ts'
import { requireMarketplaceAccount } from '../_shared/marketplaceAccountScope.ts'
import { PayloadTooLargeError, readBoundedText } from '../_shared/webhookSecurity.ts'
import { HttpError, json } from '../_shared/sync.ts'
import { NoonApiError, parseNoonKeyFile, verifyNoonCredential } from '../_shared/noonApi.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const MAX_REQUEST_BYTES = 32_000

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders)
  const admin = createClient(SUPABASE_URL, SERVICE_KEY)
  try {
    const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') || ''
    if (!token || token === SERVICE_KEY) throw new HttpError(401, 'Unauthorized')
    const { data: { user }, error } = await admin.auth.getUser(token)
    if (error || !user) throw new HttpError(401, 'Unauthorized')
    // User-context read: enforces the MFA policy and active-actor checks.
    const caller = await loadAmazonCaller(createClient, SUPABASE_URL, SERVICE_KEY, token, user.id)

    const raw = await readBoundedText(req, MAX_REQUEST_BYTES)
    const body = raw ? JSON.parse(raw) : {}
    const action = String(body?.action || 'status')
    const merchantCode = await authorizeMarketplaceWorkspace(admin, caller, user.id, body?.merchant_code)

    if (action === 'status') return json(await connectionStatus(admin, merchantCode), 200, corsHeaders)
    if (action === 'connect_key') return json(await connectWithKey(admin, merchantCode, user.id, body), 200, corsHeaders)
    if (action === 'disconnect') return json(await disconnect(admin, merchantCode, body?.marketplace_account_id), 200, corsHeaders)
    throw new HttpError(400, 'Unsupported action')
  } catch (error: any) {
    if (error instanceof PayloadTooLargeError) return json({ error: 'الملف أكبر من الحد المسموح' }, 413, corsHeaders)
    if (error instanceof SyntaxError) return json({ error: 'بيانات الطلب غير صالحة' }, 400, corsHeaders)
    if (error instanceof NoonApiError) return json({ error: error.message }, error.status, corsHeaders)
    const status = error instanceof HttpError ? error.status : 500
    if (status === 500) console.error('[noon-connect] unexpected failure:', error?.name || 'Error')
    return json({ error: status === 500 ? 'Unexpected error' : error.message }, status, corsHeaders)
  }
})

async function connectionStatus(admin: any, merchantCode: string) {
  const { data, error } = await admin.from('platform_credentials')
    .select('marketplace_account_id,seller_id,is_active,test_status,last_tested_at,last_sync_at,created_at,extra')
    .eq('merchant_code', merchantCode).eq('platform', 'noon').order('created_at')
  if (error) throw error
  const connections = (data || []).map((row: any) => ({
    marketplace_account_id: row.marketplace_account_id,
    project_code: row.seller_id,
    is_active: row.is_active,
    test_status: row.test_status,
    last_tested_at: row.last_tested_at,
    last_sync_at: row.last_sync_at,
    connected_at: row.extra?.connected_at || row.created_at,
    method: row.extra?.method === 'oauth' ? 'oauth' : 'key_file',
    reports: {
      orders: row.extra?.reports?.orders === true,
      transactions: row.extra?.reports?.transactions === true,
      invoices: row.extra?.reports?.invoices === true,
    },
  }))
  return { connections, oauth_available: false }
}

async function connectWithKey(admin: any, merchantCode: string, userId: string, body: any) {
  const account = await requireMarketplaceAccount(admin, merchantCode, 'noon', body?.marketplace_account_id, false)
  const credential = parseNoonKeyFile(body?.key_file)

  // Refuse a project already linked to another workspace before calling Noon.
  const { data: duplicate, error: duplicateError } = await admin.from('platform_credentials')
    .select('merchant_code').eq('platform', 'noon').eq('seller_id', credential.projectCode)
    .eq('is_active', true).neq('marketplace_account_id', account.id).limit(1).maybeSingle()
  if (duplicateError) throw duplicateError
  if (duplicate) throw new HttpError(409, 'مشروع نون هذا مرتبط بحساب بيع آخر في سيلبرت')

  const verified = await verifyNoonCredential(credential)
  const now = new Date().toISOString()
  const { error: saveError } = await admin.rpc('save_marketplace_credential', {
    p_account_id: account.id,
    p_merchant_code: merchantCode,
    p_platform: 'noon',
    p_seller_id: verified.projectCode,
    p_extra: {
      secret_blob: await encryptCredentialPayload({
        noon_key_id: credential.keyId,
        noon_private_key: credential.privateKey,
        noon_project_code: credential.projectCode,
      }),
      method: 'key_file',
      reports: verified.reports,
      connected_at: now,
      connected_by: userId,
    },
  })
  if (saveError) {
    throw new HttpError(409, 'تعذر حفظ الربط. تأكد أن مشروع نون غير مرتبط بحساب آخر، أو أن حساب البيع هذا مربوط بنفس المشروع، وأن المزامنة متوقفة.')
  }
  return { ok: true, project_code: verified.projectCode, reports: verified.reports }
}

async function disconnect(admin: any, merchantCode: string, requestedAccount: unknown) {
  const account = await requireMarketplaceAccount(admin, merchantCode, 'noon', requestedAccount, false)
  const { error } = await admin.rpc('disconnect_marketplace_account', { p_account_id: account.id, p_merchant_code: merchantCode })
  if (error) throw new HttpError(409, 'تعذر إلغاء الربط أثناء المزامنة. أعد المحاولة لاحقًا.')
  return { ok: true }
}
