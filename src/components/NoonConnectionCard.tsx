import { useCallback, useEffect, useRef, useState } from 'react'
import { FileKey, Unplug } from 'lucide-react'
import SellingAccountChooser from './SellingAccountChooser'
import {
  NOON_REPORT_LABELS,
  callNoonConnect,
  normalizeNoonStatus,
  readNoonKeyFile,
  type NoonConnectionStatus,
} from '../lib/noonConnection'

const NOON_COLOR = '#c9b800'

type Notice = { type: 'ok' | 'err'; text: string } | null

export default function NoonConnectionCard({ merchantCode }: { merchantCode: string }) {
  const [accountId, setAccountId] = useState('')
  const [status, setStatus] = useState<NoonConnectionStatus | null>(null)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState<'connect' | 'disconnect' | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    setLoadError('')
    try {
      setStatus(normalizeNoonStatus(await callNoonConnect({ action: 'status', merchant_code: merchantCode })))
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'تعذر تحميل حالة ربط نون')
    }
  }, [merchantCode])

  useEffect(() => { void load() }, [load])

  async function connect(file: File | undefined) {
    if (fileInput.current) fileInput.current.value = ''
    if (!file) return
    setBusy('connect'); setNotice(null)
    try {
      const keyFile = await readNoonKeyFile(file)
      await callNoonConnect({ action: 'connect_key', merchant_code: merchantCode, marketplace_account_id: accountId, key_file: keyFile })
      setNotice({ type: 'ok', text: 'تم التحقق من المفتاح وربط مشروع نون بنجاح.' })
      await load()
    } catch (error) {
      setNotice({ type: 'err', text: error instanceof Error ? error.message : 'تعذر ربط نون' })
    } finally { setBusy(null) }
  }

  async function disconnect() {
    if (!window.confirm('إلغاء ربط نون من سيلبرت؟ يُحذف المفتاح المحفوظ لدينا. لإيقافه نهائيًا احذف مستخدم الربط من حسابك في نون أيضًا.')) return
    setBusy('disconnect'); setNotice(null)
    try {
      await callNoonConnect({ action: 'disconnect', merchant_code: merchantCode, marketplace_account_id: accountId })
      setNotice({ type: 'ok', text: 'تم إلغاء ربط نون.' })
      await load()
    } catch (error) {
      setNotice({ type: 'err', text: error instanceof Error ? error.message : 'تعذر إلغاء الربط' })
    } finally { setBusy(null) }
  }

  const connection = status?.connections.find(row => row.marketplace_account_id === accountId) || null
  const connected = Boolean(connection?.is_active)
  const reports = connection ? (Object.keys(NOON_REPORT_LABELS) as (keyof typeof NOON_REPORT_LABELS)[]) : []

  return <article aria-busy={busy !== null || (!status && !loadError)} style={{ maxWidth: 'var(--integration-card-max-width, 760px)', marginTop: 'var(--integration-section-gap, 16px)', background: 'var(--surface)', border: `1px solid ${connected ? `${NOON_COLOR}88` : 'var(--border)'}`, borderRadius: 16, overflow: 'hidden', boxShadow: 'var(--shadow)' }}>
    <div style={{ height: 3, background: connected ? NOON_COLOR : 'var(--border2)' }} />
    <div style={{ padding: 18 }}>
      <div className="amazon-connection-header">
        <div className="amazon-connection-logo" aria-hidden style={{ width: 44, height: 44, display: 'grid', placeItems: 'center', borderRadius: 12, background: '#feee0033', color: '#6b6200', fontWeight: 900 }}>n</div>
        <div className="amazon-connection-copy">
          <strong>Noon</strong>
          <div style={{ color: 'var(--text2)', fontSize: 11, marginTop: 4, lineHeight: 1.7 }}>
            ربط مباشر بحسابك في نون لقراءة تقارير الطلبات والمعاملات المالية فقط. لا يغيّر سيلبرت أي شيء في متجرك على نون، وبيانات الإعلانات غير متاحة بالربط وتبقى عبر رفع الملفات.
          </div>
        </div>
        <span className="amazon-connection-status" style={{ borderRadius: 20, padding: '3px 9px', fontSize: 10, fontWeight: 800, background: connected ? '#feee0040' : 'var(--surface2)', color: connected ? '#5c5400' : 'var(--text2)', whiteSpace: 'nowrap' }}>
          {busy === 'connect' ? 'جارٍ التحقق…' : loadError ? 'تعذر التحقق' : !status ? 'جارٍ التحقق…' : connected ? 'متصل' : 'غير مربوط'}
        </span>
      </div>

      <SellingAccountChooser merchantCode={merchantCode} platform="noon" disabled={Boolean(busy)} value={accountId} onChange={account => { setAccountId(account?.id || ''); setNotice(null) }} allowCreate={!busy} />

      {connected && connection ? <dl style={{ margin: '14px 0 0', fontSize: 12, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px' }}>
        <dt style={{ color: 'var(--text2)' }}>رمز المشروع</dt><dd style={{ margin: 0 }} className="latin-number">{connection.project_code}</dd>
        <dt style={{ color: 'var(--text2)' }}>التقارير المتاحة</dt>
        <dd style={{ margin: 0 }}>{reports.map(key => <span key={key} style={{ display: 'block' }}>{connection.reports[key] ? '✓' : '✗'} {NOON_REPORT_LABELS[key]}{connection.reports[key] ? '' : ' (غير متاح لمستخدم الربط)'}</span>)}</dd>
        <dt style={{ color: 'var(--text2)' }}>تاريخ الربط</dt><dd style={{ margin: 0 }}>{formatDate(connection.connected_at)}</dd>
        <dt style={{ color: 'var(--text2)' }}>المزامنة</dt><dd style={{ margin: 0 }}>{connection.last_sync_at ? `آخر مزامنة ${formatDate(connection.last_sync_at)}` : 'المزامنة التلقائية قيد التجهيز، وستبدأ بعد تفعيلها'}</dd>
      </dl> : null}

      {!connected && status && accountId ? <details style={{ marginTop: 14, fontSize: 12, lineHeight: 1.9 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 800 }}>كيف أحصل على ملف المفتاح من نون؟</summary>
        <ol style={{ margin: '8px 0 0', paddingInlineStart: 20, color: 'var(--text2)' }}>
          <li>ادخل إلى بوابة شركاء نون بحساب مالك المشروع.</li>
          <li>من قسم المستخدمين والصلاحيات، أنشئ مستخدمًا للربط (مستخدم واجهة برمجية) باسم يدل على سيلبرت.</li>
          <li>امنحه صلاحية قراءة التقارير فقط، ولا تمنحه صلاحيات تعديل المنتجات أو الأسعار أو الطلبات.</li>
          <li>أنشئ مفتاحًا لهذا المستخدم ونزّل ملف المفتاح بصيغة ‎.json‎. تعرضه نون مرة واحدة فقط.</li>
          <li>ارفع الملف هنا. يُحفظ مشفّرًا على خوادم سيلبرت ولا يظهر لأي موظف.</li>
        </ol>
        <p style={{ margin: '8px 0 0', color: 'var(--text2)' }}>يمكنك إيقاف الربط في أي وقت بحذف مستخدم الربط من حسابك في نون، أو من زر «إلغاء الربط» هنا.</p>
      </details> : null}

      {loadError ? <div style={{ marginTop: 12 }}><p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--danger-text)' }}>{loadError}</p><button type="button" onClick={() => void load()} disabled={busy !== null} style={{ ...dangerButton(busy !== null), marginTop: 8, color: 'var(--text)', borderColor: 'var(--border)' }}>إعادة التحقق من الربط</button></div> : null}
      {notice ? <p role={notice.type === 'err' ? 'alert' : 'status'} style={{ margin: '12px 0 0', fontSize: 12, fontWeight: 700, color: notice.type === 'ok' ? 'var(--success-text)' : 'var(--danger-text)' }}>{notice.text}</p> : null}

      <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
        {!connected && status ? <>
          <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={event => void connect(event.target.files?.[0])} />
          <button type="button" onClick={() => fileInput.current?.click()} disabled={busy !== null || !accountId} style={primaryButton(busy !== null || !accountId)}>
            <FileKey size={15} /> {busy === 'connect' ? 'جارٍ التحقق من المفتاح…' : 'رفع ملف مفتاح نون'}
          </button>
        </> : null}
        {connected ? <button type="button" onClick={disconnect} disabled={busy !== null} style={dangerButton(busy !== null)}>
          <Unplug size={15} /> {busy === 'disconnect' ? 'جارٍ الإلغاء…' : 'إلغاء الربط'}
        </button> : null}
      </div>
    </div>
  </article>
}

function primaryButton(disabled: boolean) {
  return { display: 'inline-flex', alignItems: 'center', gap: 7, padding: '9px 15px', borderRadius: 9, border: '1px solid var(--border)', background: 'var(--accent-strong)', color: '#fff', fontFamily: 'inherit', fontSize: 12, fontWeight: 800, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.6 : 1 } as const
}

function dangerButton(disabled: boolean) {
  return { display: 'inline-flex', alignItems: 'center', gap: 7, padding: '8px 13px', borderRadius: 9, border: '1px solid var(--danger-bg)', background: 'var(--surface)', color: 'var(--danger-text)', fontFamily: 'inherit', fontSize: 12, fontWeight: 700, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.6 : 1 } as const
}

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleString('ar-SA-u-ca-gregory-nu-latn', { dateStyle: 'medium', timeStyle: 'short' }) : '—'
}
