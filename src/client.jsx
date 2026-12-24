import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'

import { formatKimiComposerQuota, selectKimiComposerQuota } from './composer-quota.js'
import { CHANNEL, PROVIDER } from './constants.js'
import { readLoginProgress } from './login-progress.js'

export const inject = ['slots', 'locale', 'connection', 'modelDirectories']

const NS = 'settings.kimiSubscription'
const TERMINAL_PHASES = new Set(['authenticated', 'failed', 'cancelled'])
// Host-classified login failures. The host never forwards provider text, so the
// name of the failing step is the whole diagnostic the browser gets.
const FAILURE_REASON_KEYS = Object.freeze({
  denied: 'failedDenied',
  expired: 'failedExpired',
  exchange: 'failedExchange',
  response: 'failedResponse',
  network: 'failedNetwork',
  unreachable: 'failedUnreachable',
})
const QUICK_USAGE_REFRESH_EVENT = 'dsh-kimi-subscription:refresh-quick-usage'
const QUICK_USAGE_REFRESH_MS = 60_000
// The host's region IDs, with the copy that names each one.
const REGION_KEYS = Object.freeze({
  'mainland-cn': 'regionMainland',
  global: 'regionGlobal',
})
const DEFAULT_REGION = 'mainland-cn'
const regionKey = value => Object.hasOwn(REGION_KEYS, value) ? REGION_KEYS[value] : undefined

const zh = {
  nav: 'Kimi 订阅',
  title: 'Kimi Code 订阅',
  intro: '使用 Kimi Code 会员订阅，不会与按量计费的 Kimi Open Platform 混用。模型会显示在 Kimi subscription 分组。',
  loading: '正在读取登录状态…',
  connected: '已连接',
  disconnected: '未连接',
  methodApiKey: 'Kimi Code 订阅 API Key',
  methodOauth: 'Kimi 账号设备登录',
  regionTitle: '服务站点',
  regionHint: '选择开通 Kimi Code 会员的站点。API Key 和账号登录都连接到所选站点；连接后要换站点，请先断开再重新连接。',
  regionMainland: '国内站 · kimi.com',
  regionMainlandHint: '请求发往 api.kimi.com，账号登录使用 auth.kimi.com。',
  regionGlobal: '国际站 · kimi.ai',
  regionGlobalHint: '请求发往 api.kimi.ai，账号登录使用 auth.kimi.ai。',
  connectedRegion: '服务站点：{region}',
  apiKeyTitle: '订阅 API Key（推荐）',
  apiKeyHint: '请使用 Kimi Code 控制台生成的订阅 API Key，不要填写 Kimi Open Platform 的按量计费密钥。',
  apiKeyPlaceholder: '粘贴 Kimi Code 订阅 API Key',
  saveApiKey: '保存并连接',
  saving: '保存中…',
  or: '或者',
  deviceLogin: '使用 Kimi 账号登录',
  deviceHint: '在 Kimi 登录页确认此设备代码：',
  openLogin: '打开 Kimi 登录页',
  waiting: '正在等待登录完成…',
  cancel: '取消',
  logout: '断开连接',
  retry: '重试',
  failed: '操作失败，请重试。',
  failedDenied: 'Kimi 拒绝了本次授权。请确认该账号的 Kimi Code 订阅有效，然后重试。',
  failedExpired: '设备码已过期，请重新发起登录。',
  failedExchange: 'Kimi 未能签发登录令牌，请稍后重试。',
  failedResponse: 'Kimi 返回的登录响应不完整，请重试。',
  failedNetwork: '无法连接 Kimi 授权服务，请检查网络或代理设置。',
  failedUnreachable: 'Kimi 授权服务返回异常，请稍后重试。',
  loadFailed: '无法读取 Kimi 订阅状态。',
  readyHint: '现在可在模型选择器的 Kimi subscription 分组中选择订阅模型。',
  usageTitle: '订阅余量',
  usageLoading: '正在读取余量…',
  usageFailed: '无法读取订阅余量。',
  usageEmpty: '当前账号没有返回可显示的余量信息。',
  refreshUsage: '刷新余量',
  refreshingUsage: '刷新中…',
  remaining: '剩余',
  used: '已使用',
  resetAt: '重置时间',
  weeklyQuota: '每周额度',
  monthlyQuota: '每月额度',
  codeBreakdown: 'Code 已用 {code}% · 其他 Kimi 已用 {kimi}%',
  windowQuota: '{duration} {unit}额度',
  minute: '分钟',
  hour: '小时',
  day: '天',
  week: '周',
  month: '个月',
  boosterBalance: '加量包余额',
  monthlySpend: '本月已用',
  quickUsageStatus: 'Kimi 订阅余量：{value}',
  interactiveOnly: 'Kimi Code 订阅仅用于交互式使用；批处理或转售场景请使用 Kimi Open Platform。',
  versionTitle: '插件版本',
  versionCurrent: '当前版本',
  versionLatest: '最新版本',
  versionCheck: '检查更新',
  versionChecking: '正在检查更新…',
  versionFailed: '无法检查最新版本。',
  versionUpToDate: '已是最新版本。',
  versionAvailable: '发现新版本 v{version}。',
  versionLinked: '当前为本地开发安装，请在插件仓库拉取最新代码并重新构建。',
  versionManual: '请在终端运行 dsh plugin --profile web add dsh-kimi-subscription@latest 完成更新。',
  versionUpdate: '更新插件',
  versionUpdating: '正在更新…',
  versionUpdateFailed: '更新失败，请重试或在终端手动更新。',
  versionCooling: 'v{version} 发布不久，DSH 的 pnpm 要等新版本过了发布冷却期才会安装，请稍后再更新。',
  versionCoolingUntil: 'v{version} 发布不久，DSH 的 pnpm 要等新版本过了发布冷却期才会安装，{time} 之后可以更新。',
  versionUpdated: '已更新到 v{version}。',
  versionUpdatedHint: '新版本需要重启 DSH 服务才能完全生效；仅刷新界面不会更新宿主进程中已加载的插件。',
  versionRestart: '重启 DSH 服务',
  versionRestartHint: '插件无法安全地重启宿主进程：请在运行 DSH 的终端按 Ctrl+C 结束进程，再重新运行 dsh web。',
  versionRefresh: '刷新界面',
  versionLater: '稍后',
  searchTitle: '网页搜索',
  searchScope: 'DSH 全局设置',
  searchLoading: '正在读取搜索设置…',
  searchFailed: '搜索设置读取或保存失败。',
  searchDefault: '不接管（默认）',
  searchDefaultHint: '不改动 DSH 的搜索路由，由 DSH 默认搜索或其他订阅插件的设置决定。切回此项时会恢复此前被接管的搜索来源。',
  searchAuto: '自动（按模型路由）',
  searchAutoHint: 'Kimi 模型使用 Kimi 订阅搜索；Codex 模型交给 Codex 订阅搜索（若已安装该插件）；其他模型使用 DSH 默认搜索。',
  searchKimi: '始终使用 Kimi 搜索',
  searchKimiHint: '所有模型的网页搜索都走 Kimi 订阅搜索；订阅未连接时搜索会失败。',
  searchCodexDetected: '检测到 Codex 订阅插件：DSH 搜索槽位由其管理。选择「自动 / 始终」会自动把路由写入本 profile 的 cordis.patch.yml（热加载生效，无需重启）：Kimi 模型走 Kimi 搜索，Codex 模型走 Codex 搜索，其余走 DSH 默认搜索；切回「不接管」会自动移除该补丁。',
}

const en = {
  nav: 'Kimi subscription',
  title: 'Kimi Code subscription',
  intro: 'Use a Kimi Code membership without mixing it with pay-as-you-go Kimi Open Platform credentials. Models appear under Kimi subscription.',
  loading: 'Reading connection status…',
  connected: 'Connected',
  disconnected: 'Not connected',
  methodApiKey: 'Kimi Code subscription API key',
  methodOauth: 'Kimi account device sign-in',
  regionTitle: 'Kimi Code site',
  regionHint: 'Choose the site where your Kimi Code membership is registered. The API key and account sign-in both connect to that site; to change sites later, disconnect and connect again.',
  regionMainland: 'China · kimi.com',
  regionMainlandHint: 'Requests go to api.kimi.com; account sign-in uses auth.kimi.com.',
  regionGlobal: 'International · kimi.ai',
  regionGlobalHint: 'Requests go to api.kimi.ai; account sign-in uses auth.kimi.ai.',
  connectedRegion: 'Site: {region}',
  apiKeyTitle: 'Subscription API key (recommended)',
  apiKeyHint: 'Use a subscription API key created in the Kimi Code console, not a pay-as-you-go Kimi Open Platform key.',
  apiKeyPlaceholder: 'Paste a Kimi Code subscription API key',
  saveApiKey: 'Save and connect',
  saving: 'Saving…',
  or: 'or',
  deviceLogin: 'Sign in with Kimi account',
  deviceHint: 'Confirm this device code on the Kimi sign-in page:',
  openLogin: 'Open Kimi sign-in',
  waiting: 'Waiting for sign-in to finish…',
  cancel: 'Cancel',
  logout: 'Disconnect',
  retry: 'Retry',
  failed: 'The operation failed. Try again.',
  failedDenied: 'Kimi denied this authorization. Check that the account has an active Kimi Code subscription, then retry.',
  failedExpired: 'The device code expired. Start the sign-in again.',
  failedExchange: 'Kimi did not issue a sign-in token. Try again shortly.',
  failedResponse: 'Kimi returned an incomplete sign-in response. Try again.',
  failedNetwork: 'Could not reach the Kimi authorization service. Check your network or proxy settings.',
  failedUnreachable: 'The Kimi authorization service returned an error. Try again shortly.',
  loadFailed: 'Could not read Kimi subscription status.',
  readyHint: 'You can now select a subscription model from the Kimi subscription group.',
  usageTitle: 'Subscription usage',
  usageLoading: 'Reading usage…',
  usageFailed: 'Could not read subscription usage.',
  usageEmpty: 'This account did not return any displayable usage information.',
  refreshUsage: 'Refresh usage',
  refreshingUsage: 'Refreshing…',
  remaining: 'Remaining',
  used: 'Used',
  resetAt: 'Resets',
  weeklyQuota: 'Weekly quota',
  monthlyQuota: 'Monthly quota',
  codeBreakdown: 'Code {code}% used · Other Kimi {kimi}% used',
  windowQuota: '{duration} {unit} quota',
  minute: 'minute',
  hour: 'hour',
  day: 'day',
  week: 'week',
  month: 'month',
  boosterBalance: 'Booster balance',
  monthlySpend: 'Used this month',
  quickUsageStatus: 'Kimi subscription usage: {value}',
  interactiveOnly: 'Kimi Code subscriptions are for interactive use. Use Kimi Open Platform for batch processing or resale.',
  versionTitle: 'Plugin version',
  versionCurrent: 'Current version',
  versionLatest: 'Latest version',
  versionCheck: 'Check for updates',
  versionChecking: 'Checking for updates…',
  versionFailed: 'Could not check the latest version.',
  versionUpToDate: 'You are on the latest version.',
  versionAvailable: 'A new version v{version} is available.',
  versionLinked: 'Installed from a local checkout; pull and rebuild the plugin repository to update.',
  versionManual: 'Run dsh plugin --profile web add dsh-kimi-subscription@latest in a terminal to update.',
  versionUpdate: 'Update plugin',
  versionUpdating: 'Updating…',
  versionUpdateFailed: 'The update failed. Try again or update manually in a terminal.',
  versionCooling: 'v{version} was published recently. DSH’s pnpm installs a new version only after its release cooldown; update again later.',
  versionCoolingUntil: 'v{version} was published recently. DSH’s pnpm installs a new version only after its release cooldown; update after {time}.',
  versionUpdated: 'Updated to v{version}.',
  versionUpdatedHint: 'The new version takes full effect after a DSH restart; refreshing the page alone does not reload the plugin inside the host process.',
  versionRestart: 'Restart DSH',
  versionRestartHint: 'The plugin cannot safely restart its host process: press Ctrl+C in the terminal running DSH, then run dsh web again.',
  versionRefresh: 'Refresh page',
  versionLater: 'Later',
  searchTitle: 'Web search',
  searchScope: 'DSH-wide setting',
  searchLoading: 'Reading search preference…',
  searchFailed: 'Could not read or save the search preference.',
  searchDefault: 'Do not take over (default)',
  searchDefaultHint: 'Leave DSH search routing untouched; the DSH default search or another subscription plugin decides. Switching back here restores the provider this plugin took over from.',
  searchAuto: 'Auto (route by model)',
  searchAutoHint: 'Kimi models use Kimi subscription search; Codex models delegate to Codex subscription search when that plugin is installed; other models use the DSH default search.',
  searchKimi: 'Always use Kimi search',
  searchKimiHint: 'Every model searches through the Kimi subscription; search fails while the subscription is disconnected.',
  searchCodexDetected: 'Codex subscription plugin detected: it manages the DSH search slot. Choosing Auto/Always automatically writes the route into this profile\'s cordis.patch.yml (hot-applied, no restart needed): Kimi models use Kimi search, Codex models use Codex search, others use the DSH default. Switching back to default removes the patch automatically.',
}

const STYLE = `
.kimiSubscription{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}
.kimiSubscription h2,.kimiSubscription h3,.kimiSubscription p{margin:0}.kimiSubscription h2{font-size:16px;line-height:24px;font-weight:500}.kimiSubscription h3{font-size:14px;line-height:22px;font-weight:500}
.kimiSubscriptionIntro,.kimiSubscriptionHint{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}
.kimiSubscriptionCard{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.kimiSubscriptionRow{display:flex;align-items:center;justify-content:space-between;gap:12px}.kimiSubscriptionStatus{display:flex;align-items:center;gap:8px;font-size:14px;line-height:22px;font-weight:500}
.kimiSubscriptionDot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-dimmed)}.kimiSubscriptionDot[data-state=connected]{background:var(--dsw-alias-state-success-primary)}.kimiSubscriptionDot[data-state=disconnected]{background:var(--dsw-alias-state-error-primary)}
.kimiSubscriptionMethod{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}.kimiSubscriptionActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kimiSubscriptionForm,.kimiSubscriptionFlow{display:flex;flex-direction:column;gap:10px}.kimiSubscriptionInput{width:100%;box-sizing:border-box}.kimiSubscriptionDivider{display:flex;align-items:center;gap:10px;color:var(--dsw-alias-label-dimmed);font-size:12px}.kimiSubscriptionDivider::before,.kimiSubscriptionDivider::after{content:'';height:1px;flex:1;background:var(--dsw-alias-border-l2)}
.kimiSubscriptionDevice{padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-module-platform)}.kimiSubscriptionCode{width:max-content;max-width:100%;font:600 17px/24px ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.08em;overflow-wrap:anywhere}
.kimiSubscriptionError{color:var(--dsw-alias-state-error-primary);font-size:13px;line-height:20px}.kimiSubscriptionPolicy{padding-top:2px;color:var(--dsw-alias-label-dimmed);font-size:11px;line-height:18px}
.kimiUsageHeader{display:flex;align-items:center;justify-content:space-between;gap:12px}.kimiUsageList{display:flex;flex-direction:column;gap:14px}.kimiUsageItem{display:flex;flex-direction:column;gap:6px}.kimiUsageMeta{display:flex;align-items:baseline;justify-content:space-between;gap:12px;font-size:13px;line-height:20px}.kimiUsageLabel{font-weight:500}.kimiUsageNumbers{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}.kimiUsageTrack{height:7px;overflow:hidden;border-radius:999px;background:var(--dsw-alias-bg-module-platform)}.kimiUsageFill{height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transition:width .2s ease}.kimiUsageReset{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:18px}.kimiUsageWallet{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l2);font-size:13px;line-height:20px}
.kimiComposerUsage{display:inline-flex;align-items:center;flex:0 0 auto;height:28px;box-sizing:border-box;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none}
.kimiVersionRows{display:flex;flex-direction:column;gap:6px;font-size:13px;line-height:20px}.kimiVersionRow{display:flex;align-items:center;justify-content:space-between;gap:12px}.kimiVersionValue{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.kimiVersionUpdated{display:flex;flex-direction:column;gap:10px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-module-platform)}
 .kimiSubscriptionChoices{display:flex;flex-direction:column;gap:10px}.kimiSubscriptionChoice{display:flex;align-items:flex-start;gap:10px;cursor:pointer}.kimiSubscriptionChoice input{margin-top:3px;accent-color:var(--dsw-alias-brand-primary)}.kimiSubscriptionChoiceCopy{display:flex;flex-direction:column;gap:2px}.kimiSubscriptionChoiceCopy strong{font-size:13px;line-height:20px;font-weight:500}.kimiSubscriptionChoiceCopy span{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
@media(max-width:640px){.kimiSubscriptionRow{align-items:flex-start;flex-direction:column}.kimiSubscriptionActions{width:100%}.kimiUsageHeader{align-items:flex-start;flex-direction:column}}
`

const unwrap = response => {
  if (!response?.ok) throw new Error(response?.error?.message ?? 'Kimi RPC failed')
  return response.value
}

function formatNumber(value) {
  return new Intl.NumberFormat().format(value)
}

function formatReset(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

function formatMoney(cents, currency) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100)
  } catch {
    return `${formatNumber(cents / 100)} ${currency}`
  }
}

function quotaLabel(row, index, t) {
  if (row.name) return row.name
  if (row.window?.unit === 'month' && row.window.duration === 1) return t('monthlyQuota')
  if (row.window === undefined) return index === 0 ? t('weeklyQuota') : t('usageTitle')
  return t('windowQuota')
    .replace('{duration}', String(row.window.duration))
    .replace('{unit}', t(row.window.unit))
}

function UsageCard({ call, t }) {
  const [usage, setUsage] = useState()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const generation = useRef(0)

  const load = force => {
    const current = ++generation.current
    setLoading(true)
    setError(false)
    void call('usage', { force }).then(value => {
      if (generation.current === current) {
        setUsage(value)
        if (force) window.dispatchEvent(new Event(QUICK_USAGE_REFRESH_EVENT))
      }
    }).catch(() => {
      if (generation.current === current) setError(true)
    }).finally(() => {
      if (generation.current === current) setLoading(false)
    })
  }

  useEffect(() => {
    load(false)
    return () => { generation.current += 1 }
  }, [])

  const rows = usage === undefined ? [] : [usage.summary, ...usage.limits].filter(Boolean)
  return <div className="kimiSubscriptionCard">
    <div className="kimiUsageHeader">
      <h3>{t('usageTitle')}</h3>
      <Button type="button" variant="outline" disabled={loading} onClick={() => load(true)}>{loading ? t('refreshingUsage') : t('refreshUsage')}</Button>
    </div>
    {loading && usage === undefined ? <p className="kimiSubscriptionHint" role="status">{t('usageLoading')}</p> : null}
    {error ? <p className="kimiSubscriptionError" role="alert">{t('usageFailed')}</p> : null}
    {!loading && !error && rows.length === 0 && usage?.extraUsage == null ? <p className="kimiSubscriptionHint">{t('usageEmpty')}</p> : null}
    {rows.length > 0 ? <div className="kimiUsageList">
      {rows.map((row, index) => <div className="kimiUsageItem" key={`${row.name ?? ''}:${row.window?.duration ?? ''}:${row.window?.unit ?? ''}:${index}`}>
        <div className="kimiUsageMeta">
          <span className="kimiUsageLabel">{quotaLabel(row, index, t)}</span>
          <span className="kimiUsageNumbers">{t('remaining')} {Math.round(row.remainingPercent)}% · {t('used')} {row.usedPercent !== undefined ? `${formatNumber(row.usedPercent)}%` : `${formatNumber(row.used)} / ${formatNumber(row.limit)}`}</span>
        </div>
        <div className="kimiUsageTrack" role="progressbar" aria-label={quotaLabel(row, index, t)} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(row.remainingPercent)}>
          <div className="kimiUsageFill" style={{ width: `${row.remainingPercent}%` }} />
        </div>
        {row.codeUsedPercent !== undefined && row.kimiUsedPercent !== undefined ? <div className="kimiUsageReset">{t('codeBreakdown').replace('{code}', String(row.codeUsedPercent)).replace('{kimi}', String(row.kimiUsedPercent))}</div> : null}
        {row.resetAt ? <div className="kimiUsageReset">{t('resetAt')}：{formatReset(row.resetAt)}</div> : null}
      </div>)}
    </div> : null}
    {usage?.extraUsage ? <div className="kimiUsageWallet">
      <div><div className="kimiUsageLabel">{t('boosterBalance')}</div>{usage.extraUsage.monthlyChargeLimitEnabled ? <div className="kimiUsageReset">{t('monthlySpend')}：{formatMoney(usage.extraUsage.monthlyUsedCents, usage.extraUsage.currency)}</div> : null}</div>
      <div className="kimiUsageNumbers">{formatMoney(usage.extraUsage.balanceCents, usage.extraUsage.currency)} / {formatMoney(usage.extraUsage.totalCents, usage.extraUsage.currency)}</div>
    </div> : null}
  </div>
}

function VersionCard({ call, t }) {
  const [info, setInfo] = useState()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [updateFailed, setUpdateFailed] = useState(false)
  /** A version pnpm still holds back under the profile's release-age policy. */
  const [pending, setPending] = useState()
  const [updated, setUpdated] = useState()
  const [restartHint, setRestartHint] = useState(false)
  const generation = useRef(0)

  const load = force => {
    const current = ++generation.current
    setLoading(true)
    setError(false)
    void call('plugin/version', { force }).then(value => {
      if (generation.current === current) setInfo(value)
    }).catch(() => {
      if (generation.current === current) setError(true)
    }).finally(() => {
      if (generation.current === current) setLoading(false)
    })
  }

  useEffect(() => {
    load(false)
    return () => { generation.current += 1 }
  }, [])

  const update = () => {
    setUpdating(true)
    setUpdateFailed(false)
    setPending(undefined)
    void call('plugin/update').then(value => {
      if (value?.pending === true) {
        setPending(value)
        return
      }
      setUpdated(value)
      setRestartHint(false)
    }).catch(() => setUpdateFailed(true)).finally(() => setUpdating(false))
  }

  const installKind = info?.install?.kind
  const showStatus = info !== undefined && updated === undefined
  return <div className="kimiSubscriptionCard">
    <div className="kimiUsageHeader">
      <h3>{t('versionTitle')}</h3>
      {updated === undefined ? <Button type="button" variant="outline" disabled={loading || updating} onClick={() => load(true)}>{loading ? t('versionChecking') : t('versionCheck')}</Button> : null}
    </div>
    {loading && info === undefined ? <p className="kimiSubscriptionHint" role="status">{t('versionChecking')}</p> : null}
    {error ? <p className="kimiSubscriptionError" role="alert">{t('versionFailed')}</p> : null}
    {info !== undefined ? <div className="kimiVersionRows">
      <div className="kimiVersionRow"><span>{t('versionCurrent')}</span><span className="kimiVersionValue">v{info.current}</span></div>
      <div className="kimiVersionRow"><span>{t('versionLatest')}</span><span className="kimiVersionValue">v{info.latest}</span></div>
    </div> : null}
    {showStatus ? <p className="kimiSubscriptionHint" role="status">{info.updateAvailable ? t('versionAvailable').replace('{version}', info.latest) : t('versionUpToDate')}</p> : null}
    {showStatus && info.updateAvailable && installKind === 'npm' ? <div className="kimiSubscriptionActions">
      <Button type="button" variant="primary" disabled={updating} onClick={update}>{updating ? t('versionUpdating') : t('versionUpdate')}</Button>
    </div> : null}
    {showStatus && installKind === 'link' ? <p className="kimiSubscriptionHint">{t('versionLinked')}</p> : null}
    {showStatus && info.updateAvailable && installKind === 'unknown' ? <p className="kimiSubscriptionHint">{t('versionManual')}</p> : null}
    {updateFailed ? <p className="kimiSubscriptionError" role="alert">{t('versionUpdateFailed')}</p> : null}
    {pending !== undefined ? <p className="kimiSubscriptionHint" role="status">{typeof pending.availableAt === 'number'
      ? t('versionCoolingUntil').replace('{version}', pending.version).replace('{time}', formatReset(pending.availableAt))
      : t('versionCooling').replace('{version}', pending.version)}</p> : null}
    {updated !== undefined ? <div className="kimiVersionUpdated" role="status">
      <div className="kimiSubscriptionStatus">{t('versionUpdated').replace('{version}', updated.version)}</div>
      <p className="kimiSubscriptionHint">{t('versionUpdatedHint')}</p>
      {restartHint ? <p className="kimiSubscriptionHint">{t('versionRestartHint')}</p> : null}
      <div className="kimiSubscriptionActions">
        <Button type="button" variant="outline" onClick={() => setRestartHint(true)}>{t('versionRestart')}</Button>
        <Button type="button" variant="primary" onClick={() => window.location.reload()}>{t('versionRefresh')}</Button>
        <Button type="button" variant="outline" onClick={() => setUpdated(undefined)}>{t('versionLater')}</Button>
      </div>
    </div> : null}
  </div>
}

function useQuickUsage(rpc, enabled) {
  const [quota, setQuota] = useState()
  useEffect(() => {
    if (!enabled) {
      setQuota(undefined)
      return undefined
    }
    let live = true
    let loading = false
    const load = async () => {
      if (loading) return
      loading = true
      try {
        const account = unwrap(await rpc.call(CHANNEL, 'status', {}))
        if (!live) return
        if (account?.authenticated !== true) {
          setQuota(undefined)
          return
        }
        const usage = unwrap(await rpc.call(CHANNEL, 'usage', { force: false }))
        if (live) setQuota(selectKimiComposerQuota(usage))
      } catch {
        if (live) setQuota(undefined)
      } finally {
        loading = false
      }
    }
    const refresh = () => { void load() }
    void load()
    const timer = window.setInterval(refresh, QUICK_USAGE_REFRESH_MS)
    window.addEventListener(QUICK_USAGE_REFRESH_EVENT, refresh)
    return () => {
      live = false
      window.clearInterval(timer)
      window.removeEventListener(QUICK_USAGE_REFRESH_EVENT, refresh)
    }
  }, [rpc, enabled])
  return quota
}

function KimiComposerUsage({ rpc, t, directory }) {
  const modelState = useSyncExternalStore(
    listener => directory.subscribe(listener),
    () => directory.getSnapshot(),
  )
  const enabled = modelState.current?.provider === PROVIDER
  const quota = useQuickUsage(rpc, enabled)
  const display = formatKimiComposerQuota(quota)
  if (!enabled || display === undefined) return null
  const label = t('quickUsageStatus').replace('{value}', display)
  const resetDetails = [
    quota.fiveHour?.resetAt ? `5h ${t('resetAt')} ${formatReset(quota.fiveHour.resetAt)}` : undefined,
    quota.sevenDay?.resetAt ? `7d ${t('resetAt')} ${formatReset(quota.sevenDay.resetAt)}` : undefined,
    quota.monthly?.resetAt ? `${t('monthlyQuota')} ${t('resetAt')} ${formatReset(quota.monthly.resetAt)}` : undefined,
  ].filter(Boolean)
  const title = resetDetails.length === 0 ? label : `${label}\n${resetDetails.join('\n')}`
  return <span className="kimiComposerUsage" role="status" aria-label={label} title={title}>{display}</span>
}

/** One labelled radio option with a one-line explanation. */
function Choice({ name, value, checked, disabled, onSelect, label, hint }) {
  return <label className="kimiSubscriptionChoice">
    <input type="radio" name={name} checked={checked} disabled={disabled} onChange={() => onSelect(value)} />
    <span className="kimiSubscriptionChoiceCopy"><strong>{label}</strong><span>{hint}</span></span>
  </label>
}

function SearchProviderCard({ call, t }) {
  const [pref, setPref] = useState()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const generation = useRef(0)

  useEffect(() => {
    const current = ++generation.current
    void call('preferences/status').then(value => {
      if (generation.current === current) setPref(value)
    }).catch(() => {
      if (generation.current === current) setError(true)
    })
    return () => { generation.current += 1 }
  }, [])

  const select = value => {
    if (busy || pref?.writable !== true || pref?.searchProvider === value) return
    setBusy(true)
    setError(false)
    void call('preferences/update', { searchProvider: value }).then(next => {
      setPref(next)
    }).catch(() => setError(true)).finally(() => setBusy(false))
  }

  const choice = (value, label, hint) => <Choice key={value} name="kimi-subscription-search-provider" value={value} checked={pref?.searchProvider === value} disabled={busy || pref?.writable !== true} onSelect={select} label={label} hint={hint} />

  return <div className="kimiSubscriptionCard">
    <div className="kimiUsageHeader"><h3>{t('searchTitle')}</h3><span className="kimiSubscriptionMethod">{t('searchScope')}</span></div>
    {pref === undefined && !error ? <p className="kimiSubscriptionHint" role="status">{t('searchLoading')}</p> : null}
    {error ? <p className="kimiSubscriptionError" role="alert">{t('searchFailed')}</p> : null}
    {pref !== undefined ? <div className="kimiSubscriptionChoices" role="radiogroup" aria-label={t('searchTitle')}>
      {choice('default', t('searchDefault'), t('searchDefaultHint'))}
      {choice('auto', t('searchAuto'), t('searchAutoHint'))}
      {choice('kimi', t('searchKimi'), t('searchKimiHint'))}
    </div> : null}
    {pref?.codexDetected === true ? <p className="kimiSubscriptionHint" role="note">{t('searchCodexDetected')}</p> : null}
  </div>
}

function KimiSection({ rpc, t }) {
  const [account, setAccount] = useState()
  const [accountError, setAccountError] = useState(false)
  const [flow, setFlow] = useState()
  const [apiKey, setApiKey] = useState('')
  // The region the next API key or sign-in connects to. It starts on the
  // region of the current connection, so reconnecting after a disconnect
  // stays on the same site.
  const [region, setRegion] = useState(DEFAULT_REGION)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState()
  const generation = useRef(0)
  const call = (endpoint, payload = {}) => rpc.call(CHANNEL, endpoint, payload).then(unwrap)

  useEffect(() => {
    if (regionKey(account?.region) !== undefined) setRegion(account.region)
  }, [account?.region])

  const loadAccount = () => {
    const current = ++generation.current
    setAccount(undefined)
    setAccountError(false)
    setError(undefined)
    void call('status').then(value => {
      if (generation.current === current) setAccount(value)
    }).catch(() => {
      if (generation.current === current) setAccountError(true)
    })
  }

  useEffect(() => {
    loadAccount()
    return () => { generation.current += 1 }
  }, [])

  useEffect(() => {
    if (flow?.id === undefined || TERMINAL_PHASES.has(flow.phase)) return undefined
    let polling = false
    const poll = () => {
      if (polling) return
      polling = true
      void readLoginProgress({
        flow,
        readFlow: () => call('login/status', { id: flow.id }),
        readAccount: () => call('status'),
      }).then(next => {
        setFlow(next.flow)
        setError(undefined)
        if (next.account !== undefined) setAccount(next.account)
      }).catch(() => setError(t('failed'))).finally(() => { polling = false })
    }
    const timer = window.setInterval(poll, 800)
    return () => window.clearInterval(timer)
  }, [flow?.id, flow?.phase])

  const startLogin = () => {
    setBusy(true)
    setError(undefined)
    void call('login/start', { region }).then(setFlow)
      .catch(() => setError(t('failed')))
      .finally(() => setBusy(false))
  }

  const cancelLogin = () => {
    if (flow?.id === undefined) return
    setBusy(true)
    void call('login/cancel', { id: flow.id }).then(setFlow)
      .catch(() => setError(t('failed')))
      .finally(() => setBusy(false))
  }

  const saveApiKey = event => {
    event.preventDefault()
    const value = apiKey.trim()
    if (value.length === 0) return
    setBusy(true)
    setError(undefined)
    void call('api-key/set', { apiKey: value, region }).then(next => {
      setApiKey('')
      setFlow(undefined)
      setAccount(next)
    }).catch(() => setError(t('failed'))).finally(() => setBusy(false))
  }

  const logout = () => {
    setBusy(true)
    setError(undefined)
    void call('logout').then(next => {
      setFlow(undefined)
      setAccount(next)
    }).catch(() => setError(t('failed'))).finally(() => setBusy(false))
  }

  if (accountError) {
    return <section className="kimiSubscription">
      <h2>{t('title')}</h2>
      <div className="kimiSubscriptionCard">
        <p className="kimiSubscriptionError" role="alert">{t('loadFailed')}</p>
        <div className="kimiSubscriptionActions"><Button type="button" variant="outline" onClick={loadAccount}>{t('retry')}</Button></div>
      </div>
    </section>
  }

  const signedIn = account?.authenticated === true
  const ready = account !== undefined
  const activeFlow = flow !== undefined && !TERMINAL_PHASES.has(flow.phase)
  const method = account?.method === 'oauth' ? t('methodOauth') : t('methodApiKey')
  const connectedRegionKey = regionKey(account?.region)
  const failureKey = FAILURE_REASON_KEYS[flow?.reason]
  const failureText = error ?? (failureKey === undefined ? t('failed') : t(failureKey))

  return <section className="kimiSubscription">
    <h2>{t('title')}</h2>
    <p className="kimiSubscriptionIntro">{t('intro')}</p>
    <div className="kimiSubscriptionCard">
      <div className="kimiSubscriptionRow">
        <div>
          <div className="kimiSubscriptionStatus" role="status" aria-live="polite">
            <span className="kimiSubscriptionDot" data-state={ready ? signedIn ? 'connected' : 'disconnected' : 'loading'} aria-hidden="true" />
            {ready ? signedIn ? t('connected') : t('disconnected') : t('loading')}
          </div>
          {signedIn ? <div className="kimiSubscriptionMethod">{method}</div> : null}
          {signedIn && connectedRegionKey !== undefined ? <div className="kimiSubscriptionMethod">{t('connectedRegion').replace('{region}', t(connectedRegionKey))}</div> : null}
        </div>
        {signedIn ? <div className="kimiSubscriptionActions"><Button type="button" variant="outline" disabled={busy} onClick={logout}>{t('logout')}</Button></div> : null}
      </div>

      {signedIn ? <p className="kimiSubscriptionHint">{t('readyHint')}</p> : ready && !activeFlow ? <>
        <div className="kimiSubscriptionFlow">
          <div><h3>{t('regionTitle')}</h3><p className="kimiSubscriptionHint">{t('regionHint')}</p></div>
          <div className="kimiSubscriptionChoices" role="radiogroup" aria-label={t('regionTitle')}>
            <Choice name="kimi-subscription-region" value="mainland-cn" checked={region === 'mainland-cn'} disabled={busy} onSelect={setRegion} label={t('regionMainland')} hint={t('regionMainlandHint')} />
            <Choice name="kimi-subscription-region" value="global" checked={region === 'global'} disabled={busy} onSelect={setRegion} label={t('regionGlobal')} hint={t('regionGlobalHint')} />
          </div>
        </div>
        <form className="kimiSubscriptionForm" onSubmit={saveApiKey}>
          <div><h3>{t('apiKeyTitle')}</h3><p className="kimiSubscriptionHint">{t('apiKeyHint')}</p></div>
          <Input className="kimiSubscriptionInput" type="password" value={apiKey} aria-label={t('apiKeyTitle')} placeholder={t('apiKeyPlaceholder')} autoComplete="off" spellCheck={false} onChange={event => setApiKey(event.currentTarget.value)} />
          <div className="kimiSubscriptionActions"><Button type="submit" variant="primary" disabled={busy || apiKey.trim() === ''}>{busy ? t('saving') : t('saveApiKey')}</Button></div>
        </form>
        <div className="kimiSubscriptionDivider"><span>{t('or')}</span></div>
        <div className="kimiSubscriptionActions"><Button type="button" variant="outline" disabled={busy} onClick={startLogin}>{t('deviceLogin')}</Button></div>
      </> : null}

      {!signedIn && flow?.phase === 'waiting_device' ? <div className="kimiSubscriptionFlow kimiSubscriptionDevice">
        <p className="kimiSubscriptionHint">{t('deviceHint')}</p>
        <code className="kimiSubscriptionCode">{flow.deviceCode?.userCode}</code>
        <a href={flow.deviceCode?.verificationUri} target="_blank" rel="noreferrer">{t('openLogin')}</a>
        <p className="kimiSubscriptionHint">{t('waiting')}</p>
        <div className="kimiSubscriptionActions"><Button type="button" variant="outline" disabled={busy} onClick={cancelLogin}>{t('cancel')}</Button></div>
      </div> : null}
      {!signedIn && flow?.phase === 'starting' ? <div className="kimiSubscriptionFlow"><p className="kimiSubscriptionHint">{t('waiting')}</p><div className="kimiSubscriptionActions"><Button type="button" variant="outline" disabled={busy} onClick={cancelLogin}>{t('cancel')}</Button></div></div> : null}
      {flow?.phase === 'failed' || error !== undefined ? <p className="kimiSubscriptionError" role="alert">{failureText}</p> : null}
    </div>
    {signedIn ? <UsageCard call={call} t={t} /> : null}
    <SearchProviderCard call={call} t={t} />
    <VersionCard call={call} t={t} />
    <p className="kimiSubscriptionPolicy">{t('interactiveOnly')}</p>
  </section>
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'kimi-subscription: copy')
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-kimi-subscription'
    tag.textContent = STYLE
    document.head.append(tag)
    return () => tag.remove()
  }, 'kimi-subscription: style')
  const connection = ctx.get('connection')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'kimi-subscription',
    order: 16,
    label: () => t('nav'),
    locale: NS,
    inject: () => ({ rpc: connection.rpc, t }),
  }, KimiSection))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'kimi-subscription-usage',
    order: 16,
    locale: NS,
    inject: sessionId => ({
      rpc: connection.rpc,
      t,
      directory: ctx.modelDirectories.directoryFor(sessionId).store,
    }),
  }, KimiComposerUsage))
}
