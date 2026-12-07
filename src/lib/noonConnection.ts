export type NoonConnection = {
  marketplace_account_id: string
  project_code: string
  is_active: boolean
  test_status: string | null
  last_tested_at: string | null
  last_sync_at: string | null
  connected_at: string | null
  method: 'key_file' | 'oauth'
  reports: { orders: boolean; transactions: boolean; invoices: boolean }
}

export type NoonConnectionStatus = { connections: NoonConnection[]; oauth_available: boolean }

/** Tolerates a missing or malformed response instead of breaking the integrations page. */
export function normalizeNoonStatus(value: unknown): NoonConnectionStatus {
  const body = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const rows = Array.isArray(body.connections) ? body.connections : []
  const connections = rows.filter((row): row is NoonConnection =>
    Boolean(row) && typeof row === 'object' && typeof (row as NoonConnection).marketplace_account_id === 'string')
    .map(row => ({ ...row, reports: { orders: row.reports?.orders === true, transactions: row.reports?.transactions === true, invoices: row.reports?.invoices === true } }))
  return { connections, oauth_available: body.oauth_available === true }
}

export const NOON_KEY_FILE_MAX_BYTES = 20_000

/**
 * Reads the key file chosen by the user. The text is sent once to the server
 * and is not kept in browser storage. Rejects obviously wrong files early with
 * a plain message; the server validates the contents again.
 */
export async function readNoonKeyFile(file: Pick<File, 'name' | 'size' | 'text'>): Promise<string> {
  if (!/\.json$/i.test(file.name)) throw new Error('اختر ملف المفتاح بصيغة ‎.json‎ الذي نزّلته من نون')
  if (file.size <= 0 || file.size > NOON_KEY_FILE_MAX_BYTES) throw new Error('حجم الملف لا يطابق ملف مفتاح نون')
  const text = await file.text()
  let parsed: unknown
  try { parsed = JSON.parse(text.replace(/^﻿/, '')) } catch { throw new Error('الملف ليس بصيغة JSON صحيحة') }
  const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  if (typeof body.key_id !== 'string' || typeof body.private_key !== 'string' || typeof body.project_code !== 'string') {
    throw new Error('هذا ليس ملف مفتاح نون؛ ينقصه معرّف المفتاح أو المفتاح الخاص أو رمز المشروع')
  }
  return text
}

export const NOON_REPORT_LABELS: Record<keyof NoonConnection['reports'], string> = {
  orders: 'تقرير الطلبات',
  transactions: 'المعاملات المالية لكل منتج',
  invoices: 'الفواتير والإشعارات الدائنة',
}

export async function callNoonConnect(body: Record<string, unknown>) {
  // Imported lazily so the pure helpers stay testable without env.
  const { supabase } = await import('./supabase')
  const { data: { session } } = await supabase.auth.getSession()
  const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/noon-connect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session?.access_token || ''}`,
      apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof data?.error === 'string' && data.error ? data.error : `HTTP ${response.status}`)
  return data
}
