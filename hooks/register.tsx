import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  ModelCompleteResult,
  PluginOptions,
  Register,
} from 'claude-code'

import type {
  AgentKind,
  AgentMeta,
  AgentStatus,
  ApiKeySource,
  ApiMode,
  ApiPanelView,
  LangCode,
  TargetLangCode,
  ThoughtEntry,
  TranslationDisplayMode,
  TranslationRecord,
  ViewPrefs,
} from '../types'

const PANE_ID = 'thinking-xray'
const PANE_TITLE = '思考透视'
const MAIN_KEY = 'main'
const STORE_LANG_KEY = 'thinking-xray:lang-prefs'
const STORE_API_KEY = 'thinking-xray:api-config'

// 状态与渲染体积上限：远低于单值 100,000 字符上限，避免热更新或超长思考/响应触发截断拒绝
const MAX_AGENTS = 30
const MAX_ENTRIES = 40
const MAX_STORED_CHARS = 1800
const MAX_TRANSLATION_CHARS = 1800
const MAX_TOTAL_STATE_BYTES = 70000
const MAX_BATCH_TRANSLATE = 8
const MAX_RENDERING_ENTRIES = 20
const MAX_RENDER_TEXT_BUDGET = 55000
const MAX_HTTP_BODY_PARSE_CHARS = 16000
const FLUSH_INTERVAL_MS = 250
const TRANSLATE_TIMEOUT_MS = 25000
const TEST_TIMEOUT_MS = 15000
const TEST_MAX_TOKENS = 512

const TRANSLATE_SYSTEM =
  'You are a precise technical translator for AI coding agent reasoning logs. Output ONLY the translated text with no explanations, prefixes, or surrounding quotes. Preserve code identifiers, file paths, CLI commands, API names, and Markdown formatting.'

type LangOption = {
  value: LangCode
  label: string
  promptName: string
}

const LANG_OPTIONS: readonly LangOption[] = [
  { value: 'auto', label: '自动检测', promptName: 'Auto-detected' },
  { value: 'zh', label: '简体中文', promptName: 'Simplified Chinese' },
  { value: 'zh-TW', label: '繁體中文', promptName: 'Traditional Chinese' },
  { value: 'en', label: 'English', promptName: 'English' },
  { value: 'ja', label: '日本語', promptName: 'Japanese' },
  { value: 'ko', label: '한국어', promptName: 'Korean' },
  { value: 'fr', label: 'Français', promptName: 'French' },
  { value: 'de', label: 'Deutsch', promptName: 'German' },
  { value: 'es', label: 'Español', promptName: 'Spanish' },
  { value: 'ru', label: 'Русский', promptName: 'Russian' },
]

const SRC_LANG_SELECT_OPTIONS = LANG_OPTIONS.map(({ value, label }) => ({
  value,
  label,
}))

const DST_LANG_SELECT_OPTIONS = LANG_OPTIONS.filter(
  (opt): opt is LangOption & { value: TargetLangCode } => opt.value !== 'auto',
).map(({ value, label }) => ({ value, label }))

const API_MODE_OPTIONS: readonly { value: ApiMode; label: string }[] = [
  { value: 'builtin', label: '内置模型' },
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic 兼容' },
]

const DEFAULT_PREFS: ViewPrefs = {
  selectedAgent: 'all',
  showTools: true,
  expandedIds: [],
  expandAll: false,
  srcLang: 'auto',
  dstLang: 'zh',
  autoTranslate: false,
  transMode: 'bilingual',
}

const DEFAULT_API_VIEW: ApiPanelView = {
  isOpen: false,
  mode: 'builtin',
  draftMode: 'builtin',
  baseUrl: '',
  model: '',
  hasKey: false,
  keyMask: '',
  keySource: 'none',
  notice: '',
  noticeKind: 'idle',
  formRev: 0,
}

const agentsAtom = atom(
  { plugin: 'thinking-xray', key: 'agents' } as const,
  [] as AgentMeta[],
  { shape: 'agents-1' },
)

const entriesAtom = atom(
  { plugin: 'thinking-xray', key: 'entries' } as const,
  [] as ThoughtEntry[],
  { shape: 'entries-1' },
)

const prefsAtom = atom(
  { plugin: 'thinking-xray', key: 'prefs' } as const,
  DEFAULT_PREFS,
  { shape: 'prefs-2' },
)

const translationsAtom = atom(
  { plugin: 'thinking-xray', key: 'translations' } as const,
  {} as Record<string, TranslationRecord>,
  { shape: 'translations-1' },
)

const apiViewAtom = atom(
  { plugin: 'thinking-xray', key: 'apiView' } as const,
  DEFAULT_API_VIEW,
  { shape: 'api-view-2' },
)

/** 持久化的非敏感 API 配置（明文 API Key 绝不写入 $.store） */
type StoredApiConfig = {
  mode?: ApiMode
  baseUrl?: string
  model?: string
  /** 仅绑定运行期内存 Key 所属的 origin，辅助判定跨源清理 */
  keyOrigin?: string
  /** 面板会话内是否已显式清除过默认/密钥链 Key */
  keyClearedByUser?: boolean
}

type ApiConfigPatch = Partial<StoredApiConfig> & {
  apiKey?: string
}

type EffectiveApiConfig = {
  mode: ApiMode
  baseUrl: string
  apiKey: string
  model: string
  keySource: ApiKeySource
}

type RuntimeState = {
  optionMode: ApiMode
  optionBaseUrl: string
  optionApiKey: string
  optionModel: string
  storeLoaded: boolean
  storeLoadPromise: Promise<void> | null
  panelConfig: StoredApiConfig | null
  /** 仅保存在当前会话内存中的面板 Key，绝不持久化到 $.store 或 $.state */
  sessionApiKey: string
  sessionKeyOrigin: string
  keyClearedByUser: boolean
  draftMode: ApiMode | null
  draftBaseUrl: string | null
  draftApiKey: string
  draftModel: string | null
  inFlight: Map<string, number>
  inFlightSig: Map<string, string>
  reqSeq: number
  noticeSeq: number
}

function normalizeUrlOrigin(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin.toLowerCase()
  } catch {
    return ''
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

function isLocalOrPrivateHttpHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (isLoopbackHost(h)) return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (h.endsWith('.local') || h.endsWith('.lan')) return true
  return false
}

function isSensitiveQueryParam(name: string): boolean {
  return /^(?:key|api[_-]?key|access[_-]?token|token|secret|password|passwd|auth|sig|signature)$/i.test(
    name,
  )
}

function createRuntime(options?: PluginOptions): RuntimeState {
  const rawMode = options?.apiMode
  return {
    optionMode: isApiMode(rawMode) ? rawMode : 'builtin',
    optionBaseUrl:
      typeof options?.apiBaseUrl === 'string'
        ? sanitizeSingleLine(options.apiBaseUrl).trim()
        : '',
    optionApiKey:
      typeof options?.apiKey === 'string'
        ? sanitizeSingleLine(options.apiKey).trim()
        : '',
    optionModel:
      typeof options?.apiModel === 'string'
        ? sanitizeSingleLine(options.apiModel).trim()
        : '',
    storeLoaded: false,
    storeLoadPromise: null,
    panelConfig: null,
    sessionApiKey: '',
    sessionKeyOrigin: '',
    keyClearedByUser: false,
    draftMode: null,
    draftBaseUrl: null,
    draftApiKey: '',
    draftModel: null,
    inFlight: new Map<string, number>(),
    inFlightSig: new Map<string, string>(),
    reqSeq: 0,
    noticeSeq: 0,
  }
}

let runtime: RuntimeState = createRuntime()

/** 清理 C0/C1 控制字符，保留换行，避免渲染树被引擎校验拒绝 */
function sanitize(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

/** 单行字符串清洗：去除全部控制字符（C0/C1）并折叠空白 */
function sanitizeSingleLine(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ')
}

/** 超长字符串低成本预截断（UTF-16 单位），避免对 MB 级响应调用 Array.from() 引发内存峰值 */
function preTruncateUtf16(raw: string, maxCodePoints: number): string {
  const limit = (maxCodePoints + 1) * 2
  return raw.length > limit ? raw.slice(0, limit) : raw
}

/** 按 Unicode 码点安全截断，防止切裂代理对（emoji） */
function safeSlice(text: string, start: number, end?: number): string {
  const bounded = preTruncateUtf16(text, (end ?? text.length) + 2)
  const chars = Array.from(bounded)
  return chars.slice(start, end).join('')
}

/** 保留长思考的首尾关键段落（流式时保留开头计划 + 最新推导） */
function clipThinking(raw: string): { text: string; charCount: number } {
  const clean = sanitize(raw).trim()
  const pre = preTruncateUtf16(clean, MAX_STORED_CHARS * 4)
  const chars = Array.from(pre)
  if (pre.length === clean.length && chars.length <= MAX_STORED_CHARS) {
    return { text: clean, charCount: chars.length }
  }
  if (pre.length < clean.length) {
    const headLen = 520
    const tailLen = 1180
    const approxOmitted = Math.max(0, clean.length - headLen - tailLen)
    return {
      text: `${chars.slice(0, headLen).join('')}\n…[已省略约 ${approxOmitted} 字，完整记录见 JSONL / claude-code-log]…\n${chars.slice(-tailLen).join('')}`,
      charCount: clean.length,
    }
  }
  const headLen = 520
  const tailLen = 1180
  const omitted = chars.length - headLen - tailLen
  return {
    text: `${chars.slice(0, headLen).join('')}\n…[已省略 ${omitted} 字，完整记录见 JSONL / claude-code-log]…\n${chars.slice(-tailLen).join('')}`,
    charCount: chars.length,
  }
}

function clipTranslation(raw: string): string {
  const clean = sanitize(raw).trim()
  const pre = preTruncateUtf16(clean, MAX_TRANSLATION_CHARS * 4)
  const chars = Array.from(pre)
  if (pre.length === clean.length && chars.length <= MAX_TRANSLATION_CHARS) {
    return clean
  }
  return `${chars.slice(0, MAX_TRANSLATION_CHARS - 1).join('')}…`
}

function shortLabel(raw: string, maxLen = 22): string {
  const oneLine = sanitizeSingleLine(sanitize(raw)).trim()
  const pre = preTruncateUtf16(oneLine, maxLen + 8)
  const chars = Array.from(pre)
  if (pre.length === oneLine.length && chars.length <= maxLen) return oneLine
  return `${chars.slice(0, maxLen - 1).join('')}…`
}

function firstLinePreview(raw: string, maxLen = 64): string {
  return shortLabel(raw, maxLen)
}

function shortModel(model: string): string {
  const clean = sanitizeSingleLine(model).trim()
  if (!clean) return ''
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

function isLangCode(value: unknown): value is LangCode {
  return (
    typeof value === 'string' && LANG_OPTIONS.some(opt => opt.value === value)
  )
}

function isTargetLangCode(value: unknown): value is TargetLangCode {
  return isLangCode(value) && value !== 'auto'
}

function isTransMode(value: unknown): value is TranslationDisplayMode {
  return value === 'bilingual' || value === 'translated' || value === 'original'
}

function isApiMode(value: unknown): value is ApiMode {
  return value === 'builtin' || value === 'openai' || value === 'anthropic'
}

function langMeta(code: LangCode): LangOption {
  return LANG_OPTIONS.find(opt => opt.value === code) ?? LANG_OPTIONS[1]!
}

/** 校验 API Key：允许空（免鉴权），非空时禁止 CRLF/控制字符/非 ASCII，防请求头注入 */
function validateApiKey(raw: string): { ok: true } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true }
  const withoutBearer = trimmed.replace(/^Bearer /i, '')
  if (!withoutBearer) {
    return { ok: false, error: 'API Key 不能只有 Bearer 前缀' }
  }
  if (!/^[\x21-\x7e]+$/i.test(trimmed)) {
    return {
      ok: false,
      error: 'API Key 只能包含可见 ASCII 字符，不能包含空格/换行/控制字符',
    }
  }
  if (/^Bearer /i.test(trimmed) && /\s/.test(withoutBearer)) {
    return { ok: false, error: 'API Key 中不能包含空白字符' }
  }
  return { ok: true }
}

/** 隐去敏感 Key：尽量只保留极少量末尾提示位，极短 Key 全掩码 */
function maskApiKey(key: string): string {
  const clean = sanitizeSingleLine(key).trim()
  if (!clean) return ''
  const bare = clean.replace(/^Bearer /i, '').trim()
  const chars = Array.from(bare)
  if (chars.length <= 12) return '****'
  return `${chars.slice(0, 3).join('')}…${chars.slice(-3).join('')}`
}

/** 防止错误消息或上游响应中意外回显用户 API Key 或 Bearer 令牌 */
function scrubSecret(raw: string, secret: string): string {
  const cleanRaw = sanitize(preTruncateUtf16(raw, 12000))
  const cleanSecret = sanitizeSingleLine(secret).trim()
  if (!cleanSecret) {
    return cleanRaw.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
  }
  const bare = cleanSecret.replace(/^Bearer /i, '').trim()
  const candidates = new Set<string>()
  candidates.add(cleanSecret)
  if (bare.length >= 6) candidates.add(bare)
  try {
    const encoded = encodeURIComponent(cleanSecret)
    if (encoded !== cleanSecret && encoded.length >= 6) candidates.add(encoded)
    if (bare.length >= 6) {
      const encBare = encodeURIComponent(bare)
      if (encBare !== bare) candidates.add(encBare)
    }
  } catch {
    // 忽略编码异常
  }

  let out = cleanRaw
  const sorted = [...candidates].sort((a, b) => b.length - a.length)
  for (const item of sorted) {
    if (item.length >= 4) {
      out = out.split(item).join('[REDACTED]')
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(?:sk|pk|rk|key|gho|ghp|ghs|ghu|github_pat|xox[baprs]|gsk_|hf_|xai-|csk-|AIza)[-_A-Za-z0-9.]{8,}\b/g,
      '[REDACTED]',
    )
    .replace(
      /(x-api-key|api[_-]?key|authorization|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}["']?/gi,
      '$1=[REDACTED]',
    )
  return out
}

function makePairKey(srcLang: LangCode, dstLang: TargetLangCode): string {
  return `${srcLang}->${dstLang}`
}

function makeSourceSig(entry: ThoughtEntry): string {
  return `${entry.charCount}:${safeSlice(entry.text, 0, 20)}:${safeSlice(entry.text, -20)}`
}

function nextTransMode(mode: TranslationDisplayMode): TranslationDisplayMode {
  if (mode === 'bilingual') return 'translated'
  if (mode === 'translated') return 'original'
  return 'bilingual'
}

function transModeLabel(mode: TranslationDisplayMode): string {
  switch (mode) {
    case 'bilingual':
      return '显示:双语'
    case 'translated':
      return '显示:仅译'
    case 'original':
      return '显示:原文'
  }
}

function apiModeShortLabel(mode: ApiMode): string {
  switch (mode) {
    case 'builtin':
      return '内置'
    case 'openai':
      return 'OpenAI'
    case 'anthropic':
      return 'Anthropic'
  }
}

function defaultAgentMeta(
  id: string,
  now: number,
  partial?: Partial<AgentMeta>,
): AgentMeta {
  const isMain = id === MAIN_KEY
  return {
    id,
    label: isMain ? '主智能体' : `子智能体 ${id.slice(0, 7)}`,
    kind: isMain ? 'main' : 'subagent',
    status: 'running',
    model: '',
    thoughtCount: 0,
    toolCount: 0,
    updatedAt: now,
    ...partial,
  }
}

function trimEntries(list: ThoughtEntry[]): ThoughtEntry[] {
  let trimmed = list.slice(-MAX_ENTRIES)
  let total = 0
  for (const item of trimmed) {
    total += JSON.stringify(item).length
  }
  while (trimmed.length > 1 && total > MAX_TOTAL_STATE_BYTES) {
    const dropped = trimmed[0]
    trimmed = trimmed.slice(1)
    total -= dropped ? JSON.stringify(dropped).length : 0
  }
  return trimmed
}

function trimTranslations(
  map: Record<string, TranslationRecord>,
): Record<string, TranslationRecord> {
  const pairs = Object.entries(map).sort(
    (a, b) => b[1].updatedAt - a[1].updatedAt,
  )
  const kept: [string, TranslationRecord][] = []
  let total = 0
  for (const [key, rec] of pairs) {
    if (kept.length >= MAX_ENTRIES) break
    const size = JSON.stringify(rec).length + key.length + 24
    if (kept.length > 0 && total + size > MAX_TOTAL_STATE_BYTES) break
    kept.push([key, rec])
    total += size
  }
  return Object.fromEntries(kept)
}

function statusIcon(status: AgentStatus): string {
  switch (status) {
    case 'thinking':
      return '◉'
    case 'running':
      return '●'
    case 'done':
      return '✓'
    case 'aborted':
      return '⊘'
    case 'error':
      return '✕'
  }
}

function kindBadge(kind: AgentKind): string {
  switch (kind) {
    case 'main':
      return '主'
    case 'workflow':
      return 'WF'
    case 'teammate':
      return '队'
    case 'subagent':
      return '子'
  }
}

function buildTranslatePrompt(
  text: string,
  srcLang: LangCode,
  dstLang: TargetLangCode,
): string {
  const dst = langMeta(dstLang)
  if (srcLang === 'auto') {
    return `Translate the following text into ${dst.promptName} (${dst.value}). If it is already in ${dst.promptName}, return it naturally as-is without commentary:\n\n${text}`
  }
  const src = langMeta(srcLang)
  return `Translate the following ${src.promptName} (${src.value}) text into ${dst.promptName} (${dst.value}):\n\n${text}`
}

/**
 * 校验并规范化 OpenAI / Anthropic 兼容接口地址：
 * - 拒绝非 http(s)、内嵌用户名密码、查询串凭据与 #fragment
 * - 公网主机强制 https，避免明文外发 API Key；http:// 仅允许回环与内网地址（本地 Ollama/vLLM）
 */
function resolveEndpointUrl(
  rawBaseUrl: string,
  mode: 'openai' | 'anthropic',
): { url: string } | { error: string } {
  const trimmed = rawBaseUrl.trim()
  if (!trimmed) {
    return { error: '请先填写 API 地址' }
  }
  if (/[\x00-\x1f\x7f-\x9f\s]/.test(trimmed)) {
    return { error: 'API 地址不能包含空白或控制字符' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { error: 'API 地址格式无效（需以 https:// 或 http:// 开头）' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: '仅支持 http:// 或 https:// 协议地址' }
  }
  if (parsed.username || parsed.password) {
    return { error: '请勿在 URL 中内嵌用户名或密码，请使用 API Key 栏填写' }
  }
  if (parsed.hash) {
    return { error: 'API 地址不能包含 # 片段' }
  }
  let sensitiveQueryKey = ''
  parsed.searchParams.forEach((_value, key) => {
    if (!sensitiveQueryKey && isSensitiveQueryParam(key)) {
      sensitiveQueryKey = key
    }
  })
  if (sensitiveQueryKey) {
    return {
      error: `API 地址查询参数禁止包含凭据字段（${sanitizeSingleLine(sensitiveQueryKey)}），请改用 API Key 栏`,
    }
  }
  if (parsed.protocol === 'http:' && !isLocalOrPrivateHttpHost(parsed.hostname)) {
    return {
      error: '公网 API 地址必须使用 https://（仅 localhost/127.0.0.1/局域网允许 http://）',
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (mode === 'openai') {
    if (/\/chat\/completions$/i.test(cleanPath)) {
      parsed.pathname = cleanPath
    } else if (!cleanPath) {
      parsed.pathname = '/v1/chat/completions'
    } else {
      parsed.pathname = `${cleanPath}/chat/completions`
    }
  } else {
    if (/\/messages$/i.test(cleanPath)) {
      parsed.pathname = cleanPath
    } else if (/\/v\d+(?:alpha|beta)?$/i.test(cleanPath)) {
      parsed.pathname = `${cleanPath}/messages`
    } else {
      parsed.pathname = `${cleanPath}/v1/messages`
    }
  }
  return { url: parsed.toString() }
}

/** 合并 userConfig（含系统密钥链）、非敏感面板持久化配置与运行期内存 Key */
function computeEffectiveApiConfig(
  withDrafts = false,
  $?: EngineInterface,
): EffectiveApiConfig {
  void $
  const saved = runtime.panelConfig
  const baseMode: ApiMode = saved?.mode ?? runtime.optionMode
  const baseUrl =
    saved?.baseUrl !== undefined ? saved.baseUrl : runtime.optionBaseUrl
  const baseModel =
    saved?.model !== undefined ? saved.model : runtime.optionModel

  const mode = withDrafts ? (runtime.draftMode ?? baseMode) : baseMode
  const baseUrlVal = (withDrafts ? (runtime.draftBaseUrl ?? baseUrl) : baseUrl).trim()
  const modelVal = (withDrafts ? (runtime.draftModel ?? baseModel) : baseModel).trim()

  const currentOrigin = normalizeUrlOrigin(baseUrlVal)
  const optionOrigin = normalizeUrlOrigin(runtime.optionBaseUrl)

  const draftKey = withDrafts ? runtime.draftApiKey.trim() : ''
  const sessionKey = runtime.sessionApiKey.trim()

  // 计算非草稿模式下的有效 Key 与来源
  let effectiveKey = ''
  let effectiveSource: ApiKeySource = 'none'

  // 草稿 Key 优先绑定到草稿 URL 的 origin
  if (draftKey) {
    effectiveKey = draftKey
    effectiveSource = 'panel'
  } else if (sessionKey) {
    const keyMatchesOrigin =
      !runtime.sessionKeyOrigin ||
      runtime.sessionKeyOrigin === currentOrigin ||
      mode === 'builtin'
    if (keyMatchesOrigin) {
      effectiveKey = sessionKey
      effectiveSource = 'panel'
    }
  }

  // 仅当未显式清除、且目标 origin 与 userConfig origin 匹配时，才回退到密钥链 Key
  if (!effectiveKey && !runtime.keyClearedByUser && !saved?.keyClearedByUser) {
    if (runtime.optionApiKey) {
      const sameOrigin =
        mode === 'builtin' ||
        !optionOrigin ||
        !currentOrigin ||
        optionOrigin === currentOrigin
      if (sameOrigin) {
        effectiveKey = runtime.optionApiKey
        effectiveSource = 'keychain'
      }
    }
  }

  return {
    mode,
    baseUrl: baseUrlVal,
    apiKey: effectiveKey,
    model: modelVal,
    keySource: effectiveSource,
  }
}

function buildApiViewSnapshot(
  prev: ApiPanelView,
  overrides?: Partial<ApiPanelView>,
): ApiPanelView {
  const saved = runtime.panelConfig
  const mode: ApiMode = saved?.mode ?? runtime.optionMode
  const baseUrl =
    saved?.baseUrl !== undefined ? saved.baseUrl : runtime.optionBaseUrl
  const model =
    saved?.model !== undefined ? saved.model : runtime.optionModel
  const cfg = computeEffectiveApiConfig(false)
  return {
    ...prev,
    mode,
    draftMode: runtime.draftMode ?? mode,
    baseUrl: sanitizeSingleLine(baseUrl),
    model: sanitizeSingleLine(model),
    hasKey: cfg.apiKey.length > 0,
    keyMask: maskApiKey(cfg.apiKey),
    keySource: cfg.keySource,
    ...overrides,
  }
}

function clearDrafts(): void {
  runtime.draftMode = null
  runtime.draftBaseUrl = null
  runtime.draftApiKey = ''
  runtime.draftModel = null
}

/** 去除推理模型偶发包裹在 content 中的 <think>...</think> 或未闭合 <think> 前缀 */
function stripReasoningTag(text: string): string {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
  if (cleaned) return cleaned
  // 若仅存在未闭合 <think>，返回空（避免将内部推理当译文）
  if (/<think>/i.test(text)) return ''
  return text.trim()
}

function extractOpenAiText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const choices = (payload as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) return ''
  const msg = (choices[0] as { message?: unknown })?.message
  if (!msg || typeof msg !== 'object') return ''
  const content = (msg as { content?: unknown }).content
  if (typeof content === 'string') return stripReasoningTag(content)
  if (Array.isArray(content)) {
    const joined = content
      .map(part => {
        if (!part || typeof part !== 'object') return ''
        const rec = part as { type?: unknown; text?: unknown }
        if (
          rec.type !== undefined &&
          rec.type !== 'text' &&
          rec.type !== 'output_text'
        ) {
          return ''
        }
        return typeof rec.text === 'string' ? rec.text : ''
      })
      .join('')
    return stripReasoningTag(joined)
  }
  return ''
}

function extractAnthropicText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const content = (payload as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  const joined = content
    .map(block =>
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : '',
    )
    .join('')
  return stripReasoningTag(joined)
}

function extractPayloadError(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const rec = payload as {
    error?: { message?: unknown } | string
    message?: unknown
    msg?: unknown
    detail?: unknown
  }
  if (typeof rec.error === 'string') return rec.error
  if (rec.error && typeof rec.error === 'object') {
    if (typeof rec.error.message === 'string') return rec.error.message
    if (typeof (rec.error as { msg?: unknown }).msg === 'string') {
      return (rec.error as { msg: string }).msg
    }
  }
  if (typeof rec.message === 'string') return rec.message
  if (typeof rec.msg === 'string') return rec.msg
  if (typeof rec.detail === 'string') return rec.detail
  if (Array.isArray(rec.detail)) {
    const joined = rec.detail
      .map(item => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          const msg = (item as { msg?: unknown; message?: unknown }).msg ??
            (item as { message?: unknown }).message
          return typeof msg === 'string' ? msg : ''
        }
        return ''
      })
      .filter(Boolean)
      .join('; ')
    if (joined) return joined
  }
  return ''
}

function extractHttpErrorMessage(
  status: number,
  bodyText: string,
  secret: string,
): string {
  if (status >= 300 && status < 400) {
    return `接口返回重定向 (${status})，请直接填写最终地址`
  }
  const capped = preTruncateUtf16(bodyText, MAX_HTTP_BODY_PARSE_CHARS)
  let detail = ''
  try {
    const parsed = JSON.parse(capped) as unknown
    if (typeof parsed === 'string') {
      detail = parsed
    } else {
      detail = extractPayloadError(parsed)
    }
  } catch {
    detail = capped
  }
  if (!detail) detail = capped
  const safe = shortLabel(scrubSecret(detail, secret), 72)
  return safe ? `HTTP ${status}: ${safe}` : `HTTP ${status}`
}

async function upsertAgent(
  $: EngineInterface,
  id: string,
  patch: Partial<AgentMeta>,
  deltas?: { thoughtDelta?: number; toolDelta?: number },
): Promise<void> {
  const safeId = sanitizeSingleLine(id)
  if (!safeId) return
  const now = await $.clock.now()
  const safePatch: Partial<AgentMeta> = { ...patch }
  if (safePatch.label !== undefined) {
    safePatch.label = shortLabel(safePatch.label, 36)
  }
  if (safePatch.model !== undefined) {
    safePatch.model = sanitizeSingleLine(safePatch.model).trim()
  }
  await update($, agentsAtom, list => {
    const idx = list.findIndex(a => a.id === safeId)
    let nextList: AgentMeta[]
    if (idx === -1) {
      const created = defaultAgentMeta(safeId, now, {
        ...safePatch,
        thoughtCount: deltas?.thoughtDelta ?? safePatch.thoughtCount ?? 0,
        toolCount: deltas?.toolDelta ?? safePatch.toolCount ?? 0,
      })
      nextList = [...list, created]
    } else {
      const prev = list[idx]!
      const updated: AgentMeta = {
        ...prev,
        ...safePatch,
        label: safePatch.label || prev.label,
        model: safePatch.model || prev.model,
        thoughtCount: prev.thoughtCount + (deltas?.thoughtDelta ?? 0),
        toolCount: prev.toolCount + (deltas?.toolDelta ?? 0),
        updatedAt: now,
      }
      nextList = [...list.slice(0, idx), updated, ...list.slice(idx + 1)]
    }
    if (nextList.length > MAX_AGENTS) {
      // 始终保留主智能体，淘汰最早更新的非主智能体
      const main = nextList.find(a => a.id === MAIN_KEY)
      const others = nextList
        .filter(a => a.id !== MAIN_KEY)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_AGENTS - (main ? 1 : 0))
      nextList = main ? [main, ...others] : others
    }
    return nextList
  })
}

async function upsertEntry(
  $: EngineInterface,
  entry: ThoughtEntry,
): Promise<boolean> {
  let isNew = false
  await update($, entriesAtom, list => {
    const idx = list.findIndex(item => item.id === entry.id)
    if (idx === -1) {
      isNew = true
      return trimEntries([...list, entry])
    }
    isNew = false
    const nextList = [...list]
    nextList[idx] = entry
    return trimEntries(nextList)
  })
  return isNew
}

/** 更新语言与翻译偏好，并跨会话持久化到 $.store */
async function updateLangPrefs(
  $: EngineInterface,
  updater: (prev: ViewPrefs) => ViewPrefs,
): Promise<ViewPrefs> {
  let latest = DEFAULT_PREFS
  await update($, prefsAtom, prev => {
    latest = updater(prev)
    return latest
  })
  try {
    await $.store.set(STORE_LANG_KEY, {
      srcLang: latest.srcLang,
      dstLang: latest.dstLang,
      autoTranslate: latest.autoTranslate,
      transMode: latest.transMode,
    })
  } catch {
    // 持久化失败不影响当前会话生效
  }
  return latest
}

/** 启动时读取跨会话保存的翻译语言配置 */
async function loadSavedLangPrefs($: EngineInterface): Promise<void> {
  try {
    const saved = await $.store.get(STORE_LANG_KEY)
    if (!saved || typeof saved !== 'object') return
    const rec = saved as Record<string, unknown>
    await update($, prefsAtom, prev => {
      const srcLang = isLangCode(rec.srcLang) ? rec.srcLang : prev.srcLang
      const dstLang = isTargetLangCode(rec.dstLang) ? rec.dstLang : prev.dstLang
      const autoTranslate =
        typeof rec.autoTranslate === 'boolean'
          ? rec.autoTranslate
          : prev.autoTranslate
      const transMode = isTransMode(rec.transMode)
        ? rec.transMode
        : prev.transMode
      return {
        ...prev,
        srcLang: srcLang !== 'auto' && srcLang === dstLang ? 'auto' : srcLang,
        dstLang,
        autoTranslate,
        transMode,
      }
    })
  } catch {
    // 读取存储失败时沿用默认偏好
  }
}

/** 并发安全的持久化配置加载：全部并发调用共享同一个进行中的加载 Promise */
async function ensureApiConfigLoaded($: EngineInterface): Promise<boolean> {
  if (runtime.storeLoaded) return true
  if (!runtime.storeLoadPromise) {
    runtime.storeLoadPromise = (async () => {
      try {
        const raw = await $.store.get(STORE_API_KEY)
        if (raw && typeof raw === 'object') {
          const rec = raw as Record<string, unknown>
          const parsed: StoredApiConfig = {}
          if (isApiMode(rec.mode)) parsed.mode = rec.mode
          if (typeof rec.baseUrl === 'string') {
            parsed.baseUrl = sanitizeSingleLine(rec.baseUrl).trim()
          }
          if (typeof rec.model === 'string') {
            parsed.model = sanitizeSingleLine(rec.model).trim()
          }
          if (typeof rec.keyOrigin === 'string') {
            parsed.keyOrigin = rec.keyOrigin
          }
          if (typeof rec.keyClearedByUser === 'boolean') {
            parsed.keyClearedByUser = rec.keyClearedByUser
          }
          runtime.panelConfig = parsed
          if (parsed.keyClearedByUser) {
            runtime.keyClearedByUser = true
          }
        }
        runtime.storeLoaded = true
      } catch {
        runtime.storeLoadPromise = null
      }
    })()
  }
  await runtime.storeLoadPromise
  await update($, apiViewAtom, prev => buildApiViewSnapshot(prev))
  return runtime.storeLoaded
}

/** 仅将非敏感配置持久化到 $.store，并更新视图状态；运行期 API Key 保留在内存中 */
async function persistApiConfigAndView(
  $: EngineInterface,
  nextConfig: StoredApiConfig | null,
  noticeText: string,
  noticeKind: 'ok' | 'error' | 'idle' = 'ok',
): Promise<boolean> {
  const loaded = await ensureApiConfigLoaded($)
  if (!loaded) {
    await update($, apiViewAtom, prev =>
      buildApiViewSnapshot(prev, {
        notice: '读取本地配置存储失败，请稍后重试',
        noticeKind: 'error',
      }),
    )
    return false
  }

  runtime.noticeSeq += 1

  let storeFailed = false
  if (nextConfig === null) {
    runtime.panelConfig = null
    try {
      await $.store.delete(STORE_API_KEY)
    } catch {
      storeFailed = true
    }
  } else {
    // 绝不持久化明文 apiKey；若存在运行期内存 Key 且绑定 origin 有变，仅持久化非敏感关联信息
    runtime.panelConfig = nextConfig
    const toStore: StoredApiConfig = {
      ...nextConfig,
      keyOrigin: runtime.sessionKeyOrigin || nextConfig.keyOrigin,
    }
    try {
      await $.store.set(STORE_API_KEY, toStore)
    } catch {
      storeFailed = true
    }
  }

  await update($, apiViewAtom, prev =>
    buildApiViewSnapshot(prev, {
      notice: storeFailed ? `${noticeText}（仅本次会话生效）` : noticeText,
      noticeKind: storeFailed ? 'error' : noticeKind,
      formRev: prev.formRev + 1,
    }),
  )
  return !storeFailed
}

/** 保存面板内配置（校验 URL / Key / 模型；敏感 Key 仅保存到当前会话内存） */
async function savePanelApiConfig(
  $: EngineInterface,
  patch: ApiConfigPatch,
): Promise<boolean> {
  const loaded = await ensureApiConfigLoaded($)
  if (!loaded) {
    await update($, apiViewAtom, prev =>
      buildApiViewSnapshot(prev, {
        notice: '读取本地配置存储失败，请稍后重试',
        noticeKind: 'error',
      }),
    )
    return false
  }

  const prevCfg = runtime.panelConfig ?? {}
  const merged: StoredApiConfig = {
    ...prevCfg,
    mode: patch.mode ?? runtime.draftMode ?? prevCfg.mode ?? runtime.optionMode,
    baseUrl:
      patch.baseUrl !== undefined
        ? sanitizeSingleLine(patch.baseUrl).trim()
        : runtime.draftBaseUrl !== null
          ? sanitizeSingleLine(runtime.draftBaseUrl).trim()
          : (prevCfg.baseUrl ?? runtime.optionBaseUrl),
    model:
      patch.model !== undefined
        ? sanitizeSingleLine(patch.model).trim()
        : runtime.draftModel !== null
          ? sanitizeSingleLine(runtime.draftModel).trim()
          : (prevCfg.model ?? runtime.optionModel),
  }

  const incomingKey =
    patch.apiKey !== undefined
      ? sanitizeSingleLine(patch.apiKey).trim()
      : runtime.draftApiKey.trim()
  const incomingUrl =
    patch.baseUrl !== undefined
      ? sanitizeSingleLine(patch.baseUrl).trim()
      : runtime.draftBaseUrl !== null
        ? sanitizeSingleLine(runtime.draftBaseUrl).trim()
        : merged.baseUrl ?? ''

  // 校验模式为 builtin 时，不再保留未提交的第三方 key 到错误地址（仅保留自定义模型名若用户显式填写）
  if (merged.mode === 'builtin') {
    clearDrafts()
    return persistApiConfigAndView($, merged, '已保存：使用内置模型')
  }

  // 自定义模式校验 URL 与模型
  const urlCheck = resolveEndpointUrl(incomingUrl, merged.mode ?? 'openai')
  if ('error' in urlCheck) {
    await update($, apiViewAtom, prev =>
      buildApiViewSnapshot(prev, {
        notice: urlCheck.error,
        noticeKind: 'error',
      }),
    )
    return false
  }
  merged.baseUrl = incomingUrl

  if (!merged.model) {
    await update($, apiViewAtom, prev =>
      buildApiViewSnapshot(prev, {
        notice: '请先填写模型名称（如 gpt-4o-mini / deepseek-chat）',
        noticeKind: 'error',
      }),
    )
    return false
  }

  // 校验 API Key 格式
  if (incomingKey) {
    const keyCheck = validateApiKey(incomingKey)
    if (!keyCheck.ok) {
      await update($, apiViewAtom, prev =>
        buildApiViewSnapshot(prev, {
          notice: keyCheck.error,
          noticeKind: 'error',
        }),
      )
      return false
    }
  }

  const nextOrigin = normalizeUrlOrigin(incomingUrl)
  const prevOrigin =
    runtime.sessionKeyOrigin ||
    normalizeUrlOrigin(prevCfg.baseUrl ?? runtime.optionBaseUrl)

  // 跨源切换且未提供新 Key 时自动清空旧运行期 Key，防止跨源泄露凭据
  let keyNoticeSuffix = ''
  if (incomingKey) {
    runtime.sessionApiKey = incomingKey
    runtime.sessionKeyOrigin = nextOrigin
    runtime.keyClearedByUser = false
    merged.keyClearedByUser = false
  } else if (runtime.sessionApiKey && prevOrigin && nextOrigin && prevOrigin !== nextOrigin) {
    runtime.sessionApiKey = ''
    runtime.sessionKeyOrigin = ''
    merged.keyClearedByUser = true
    runtime.keyClearedByUser = true
    keyNoticeSuffix = '（地址已切换，旧 Key 已清空，请重新填写）'
  }

  // 若用户此前在密钥链配置了 Key，但本次切换了不同 origin 且未提供新 Key，不向新 origin 回退密钥链 Key
  const optionOrigin = normalizeUrlOrigin(runtime.optionBaseUrl)
  if (
    !runtime.sessionApiKey &&
    runtime.optionApiKey &&
    optionOrigin &&
    nextOrigin &&
    optionOrigin !== nextOrigin &&
    !runtime.keyClearedByUser
  ) {
    // 不删除 optionApiKey，仅阻止发往不同 origin（由 computeEffectiveApiConfig 的 origin 校验处理）
    keyNoticeSuffix = '（已切换地址，如需鉴权请填写该地址对应的 API Key）'
  }

  merged.keyOrigin = runtime.sessionApiKey ? runtime.sessionKeyOrigin : undefined
  clearDrafts()
  return persistApiConfigAndView(
    $,
    merged,
    `已保存配置${keyNoticeSuffix}`,
    'ok',
  )
}

/** 清除当前会话内存中的 API Key，并阻止回退到密钥链 Key */
async function clearPanelApiKey($: EngineInterface): Promise<void> {
  const loaded = await ensureApiConfigLoaded($)
  if (!loaded) return
  runtime.noticeSeq += 1
  runtime.sessionApiKey = ''
  runtime.sessionKeyOrigin = ''
  runtime.draftApiKey = ''
  runtime.keyClearedByUser = true

  const hadOptionKey = runtime.optionApiKey.length > 0
  const nextCfg: StoredApiConfig = {
    ...(runtime.panelConfig ?? {}),
    keyOrigin: undefined,
    keyClearedByUser: true,
  }
  runtime.panelConfig = nextCfg
  try {
    await $.store.set(STORE_API_KEY, nextCfg)
  } catch {
    // 忽略持久化失败
  }

  await update($, apiViewAtom, prev =>
    buildApiViewSnapshot(prev, {
      notice: hadOptionKey
        ? '已清除当前 Key（并禁用默认/密钥链 Key，需新填 Key 才能鉴权）'
        : '已清除 API Key',
      noticeKind: 'ok',
      formRev: prev.formRev + 1,
    }),
  )
}

/** 清除面板所有覆盖，恢复跟随 userConfig / 内置默认配置 */
async function resetApiToBuiltin($: EngineInterface): Promise<void> {
  const loaded = await ensureApiConfigLoaded($)
  if (!loaded) return
  runtime.noticeSeq += 1
  runtime.sessionApiKey = ''
  runtime.sessionKeyOrigin = ''
  runtime.keyClearedByUser = false
  clearDrafts()
  await persistApiConfigAndView($, null, '已恢复默认配置（跟随 userConfig / 内置模型）')
}

/** 切换面板内待编辑协议草稿（不落盘，等点击保存后生效） */
async function setDraftApiMode(
  $: EngineInterface,
  nextMode: ApiMode,
): Promise<void> {
  await ensureApiConfigLoaded($)
  runtime.draftMode = nextMode
  // 从自定义切换到 builtin 时若未自定义内置模型，清空第三方模型名草稿避免串用
  if (nextMode === 'builtin') {
    if (runtime.draftModel === null) runtime.draftModel = ''
    if (runtime.draftBaseUrl === null) runtime.draftBaseUrl = ''
  }
  await update($, apiViewAtom, prev =>
    buildApiViewSnapshot(prev, {
      draftMode: nextMode,
      notice: `已选择「${apiModeShortLabel(nextMode)}」，点击保存配置生效`,
      noticeKind: 'idle',
    }),
  )
}

type TranslateCallResult = { ok: true; text: string } | { ok: false; error: string }

function isReasoningModel(model: string): boolean {
  return /^(?:o1|o3|o4|gpt-5)/i.test(model.trim())
}

/** 使用内置 Claude Code 模型翻译（支持可选自定义 model 名，失败时回退当前会话模型） */
async function callBuiltinTranslate(
  $: EngineInterface,
  prompt: string,
  preferredModel: string,
  maxTokens: number,
  timeoutMs: number,
): Promise<TranslateCallResult> {
  const primaryModel = preferredModel.trim() || 'haiku'
  const req = {
    model: primaryModel,
    system: TRANSLATE_SYSTEM,
    prompt,
    maxTokens: Math.max(256, maxTokens),
    effort: 'low' as const,
    timeoutMs,
  }

  let res: ModelCompleteResult | undefined
  let firstErr: unknown
  try {
    res = await $.model.complete(req)
    if (!res.isAnswered && res.reason === 'api-error') {
      try {
        const fallbackModel = await $.session.model()
        if (fallbackModel && fallbackModel !== primaryModel) {
          res = await $.model.complete({ ...req, model: fallbackModel })
        }
      } catch {
        // 回退失败保留首次响应
      }
    }
  } catch (err) {
    firstErr = err
    try {
      const fallbackModel = await $.session.model()
      if (fallbackModel && fallbackModel !== primaryModel) {
        res = await $.model.complete({ ...req, model: fallbackModel })
      }
    } catch {
      // 抛出首次错误
    }
  }

  if (!res) {
    const rawMsg = firstErr instanceof Error ? firstErr.message : String(firstErr)
    return {
      ok: false,
      error: shortLabel(scrubSecret(rawMsg || '翻译调用失败', ''), 64),
    }
  }

  if (res.isAnswered && res.text.trim()) {
    return {
      ok: true,
      text: scrubSecret(res.text.trim(), runtime.sessionApiKey || runtime.optionApiKey),
    }
  }
  if (!res.isAnswered) {
    if (res.reason === 'api-error') {
      return {
        ok: false,
        error: `API 错误${res.status ? ` (${res.status})` : ''}`,
      }
    }
    if (res.reason === 'aborted') {
      return { ok: false, error: '请求超时或已取消' }
    }
  }
  return { ok: false, error: '模型返回空内容' }
}

/** 使用用户自定义的 OpenAI 兼容或 Anthropic 兼容 HTTP API 翻译 */
async function callCustomHttpTranslate(
  $: EngineInterface,
  cfg: EffectiveApiConfig,
  prompt: string,
  maxTokens: number,
  timeoutMs: number,
): Promise<TranslateCallResult> {
  if (cfg.mode === 'builtin') {
    return callBuiltinTranslate($, prompt, cfg.model, maxTokens, timeoutMs)
  }

  const endpoint = resolveEndpointUrl(cfg.baseUrl, cfg.mode)
  if ('error' in endpoint) {
    return { ok: false, error: endpoint.error }
  }
  const model = cfg.model.trim()
  if (!model) {
    return {
      ok: false,
      error: '请先填写模型名称（如 gpt-4o-mini / deepseek-chat）',
    }
  }
  if (cfg.apiKey) {
    const keyCheck = validateApiKey(cfg.apiKey)
    if (!keyCheck.ok) {
      return { ok: false, error: keyCheck.error }
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  const isBearerKey = /^Bearer /i.test(cfg.apiKey)
  const bareKey = isBearerKey ? cfg.apiKey.replace(/^Bearer /i, '') : cfg.apiKey

  let body: string
  const effectiveMaxTokens = Math.max(256, maxTokens)

  if (cfg.mode === 'openai') {
    const parsedEndpoint = new URL(endpoint.url)
    const isAzureOpenAi =
      parsedEndpoint.hostname.toLowerCase().endsWith('.openai.azure.com') ||
      /\/openai\/deployments\//i.test(parsedEndpoint.pathname)
    if (cfg.apiKey) {
      if (isAzureOpenAi && !isBearerKey) {
        headers['api-key'] = bareKey
      } else {
        headers['Authorization'] = isBearerKey
          ? `Bearer ${bareKey}`
          : `Bearer ${bareKey}`
      }
    }
    const tokenField = isReasoningModel(model)
      ? 'max_completion_tokens'
      : 'max_tokens'
    body = JSON.stringify({
      model,
      [tokenField]: effectiveMaxTokens,
      messages: [
        { role: 'system', content: TRANSLATE_SYSTEM },
        { role: 'user', content: prompt },
      ],
    })
  } else {
    headers['anthropic-version'] = '2023-06-01'
    if (cfg.apiKey) {
      if (isBearerKey) {
        headers['Authorization'] = `Bearer ${bareKey}`
      } else {
        headers['x-api-key'] = bareKey
      }
    }
    body = JSON.stringify({
      model,
      max_tokens: effectiveMaxTokens,
      system: TRANSLATE_SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    })
  }

  try {
    // 禁用自动重定向，避免 API Key 随 3xx 跳转到第三方域名
    const resp = await $.http.fetch(endpoint.url, {
      method: 'POST',
      headers,
      body,
      timeoutMs,
      redirect: 'manual',
    })
    if (!resp.ok) {
      return {
        ok: false,
        error: extractHttpErrorMessage(resp.status, resp.text, cfg.apiKey),
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(resp.text)
    } catch {
      return { ok: false, error: '接口返回非 JSON 响应' }
    }
    // 许多中转网关在 HTTP 200 中返回 {"error": ...}
    const payloadErr = extractPayloadError(parsed)
    if (payloadErr) {
      const safeErr = shortLabel(scrubSecret(payloadErr, cfg.apiKey), 72)
      return { ok: false, error: safeErr ? `接口报错: ${safeErr}` : '接口返回错误' }
    }
    const text =
      cfg.mode === 'openai'
        ? extractOpenAiText(parsed)
        : extractAnthropicText(parsed)
    if (!text) {
      return { ok: false, error: '模型返回空内容' }
    }
    return { ok: true, text: scrubSecret(text, cfg.apiKey) }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      error: shortLabel(scrubSecret(rawMsg || '网络请求失败', cfg.apiKey), 72),
    }
  }
}

/** 统一翻译入口：按当前有效配置路由到内置模型或自定义 HTTP API */
async function executeTranslate(
  $: EngineInterface,
  cfg: EffectiveApiConfig,
  prompt: string,
  maxTokens = 2048,
  timeoutMs = TRANSLATE_TIMEOUT_MS,
): Promise<TranslateCallResult> {
  if (cfg.mode === 'builtin') {
    return callBuiltinTranslate($, prompt, cfg.model, maxTokens, timeoutMs)
  }
  return callCustomHttpTranslate($, cfg, prompt, maxTokens, timeoutMs)
}

/** 测试当前表单（含未保存草稿）的 API/Key/模型连通性，带请求序号守卫防旧请求覆盖新提示 */
async function testApiConnection($: EngineInterface): Promise<void> {
  const loaded = await ensureApiConfigLoaded($)
  if (!loaded) return
  const cfg = computeEffectiveApiConfig(true)
  const prefs = await read($, prefsAtom)
  const seq = ++runtime.noticeSeq
  const startedAt = await $.clock.now()

  // 校验当前草稿格式，避免带非法 URL/Key 发请求
  if (cfg.mode !== 'builtin') {
    const urlCheck = resolveEndpointUrl(cfg.baseUrl, cfg.mode)
    if ('error' in urlCheck) {
      await update($, apiViewAtom, prev =>
        buildApiViewSnapshot(prev, {
          notice: `连接失败: ${urlCheck.error}`,
          noticeKind: 'error',
        }),
      )
      return
    }
    if (!cfg.model) {
      await update($, apiViewAtom, prev =>
        buildApiViewSnapshot(prev, {
          notice: '连接失败: 请先填写模型名称',
          noticeKind: 'error',
        }),
      )
      return
    }
    if (cfg.apiKey && !validateApiKey(cfg.apiKey).ok) {
      await update($, apiViewAtom, prev =>
        buildApiViewSnapshot(prev, {
          notice: '连接失败: API Key 包含非法字符',
          noticeKind: 'error',
        }),
      )
      return
    }
  }

  await update($, apiViewAtom, prev =>
    buildApiViewSnapshot(prev, {
      notice: `正在测试 ${apiModeShortLabel(cfg.mode)} 连接…`,
      noticeKind: 'testing',
    }),
  )

  const testPrompt = buildTranslatePrompt('Hello', 'en', prefs.dstLang)
  const result = await executeTranslate(
    $,
    cfg,
    testPrompt,
    TEST_MAX_TOKENS,
    TEST_TIMEOUT_MS,
  )
  if (seq !== runtime.noticeSeq) return

  const elapsedMs = Math.max(0, (await $.clock.now()) - startedAt)
  if (result.ok) {
    const preview = shortLabel(result.text, 24)
    await update($, apiViewAtom, prev =>
      buildApiViewSnapshot(prev, {
        notice: `连接成功 (${elapsedMs}ms) · 示例: ${preview}`,
        noticeKind: 'ok',
      }),
    )
  } else {
    await update($, apiViewAtom, prev =>
      buildApiViewSnapshot(prev, {
        notice: `连接失败: ${result.error}`,
        noticeKind: 'error',
      }),
    )
  }
}

/** 翻译单条思考块：首个 await 前同步占位，按 entry.id 分配单调请求序号防并发与过期回写 */
async function translateEntry(
  $: EngineInterface,
  entry: ThoughtEntry,
  srcLang: LangCode,
  dstLang: TargetLangCode,
  force = false,
): Promise<void> {
  if (entry.kind !== 'thinking' || !entry.text.trim()) return

  const pairKey = makePairKey(srcLang, dstLang)
  const sourceSig = makeSourceSig(entry)

  const existingReq = runtime.inFlight.get(entry.id)
  const existingSig = runtime.inFlightSig.get(entry.id)
  if (existingReq !== undefined && !force && existingSig === sourceSig) return
  const mySeq = ++runtime.reqSeq
  runtime.inFlight.set(entry.id, mySeq)
  runtime.inFlightSig.set(entry.id, sourceSig)

  const cfg: EffectiveApiConfig = {
    mode: 'builtin',
    baseUrl: '',
    apiKey: '',
    model: '',
    keySource: 'none',
  }

  try {
    await ensureApiConfigLoaded($)
    Object.assign(cfg, computeEffectiveApiConfig(false))

    const currentMap = await read($, translationsAtom)
    const prevRec = currentMap[entry.id]
    if (
      !force &&
      prevRec &&
      prevRec.pairKey === pairKey &&
      prevRec.sourceSig === sourceSig &&
      prevRec.status === 'done'
    ) {
      return
    }

    const startedAt = await $.clock.now()

    // 源与目标相同时直接返回原文，不浪费模型请求
    if (srcLang !== 'auto' && srcLang === dstLang) {
      if (runtime.inFlight.get(entry.id) !== mySeq) return
      await update($, translationsAtom, map =>
        trimTranslations({
          ...map,
          [entry.id]: {
            pairKey,
            srcLang,
            dstLang,
            sourceSig,
            status: 'done',
            text: entry.text,
            updatedAt: startedAt,
          },
        }),
      )
      return
    }

    if (runtime.inFlight.get(entry.id) !== mySeq) return
    await update($, translationsAtom, map =>
      trimTranslations({
        ...map,
        [entry.id]: {
          pairKey,
          srcLang,
          dstLang,
          sourceSig,
          status: 'pending',
          text:
            map[entry.id]?.pairKey === pairKey ? map[entry.id]!.text : '',
          updatedAt: startedAt,
        },
      }),
    )

    const prompt = buildTranslatePrompt(entry.text, srcLang, dstLang)
    const res = await executeTranslate($, cfg, prompt)
    if (runtime.inFlight.get(entry.id) !== mySeq) return
    const finishedAt = await $.clock.now()

    const nextRec: TranslationRecord = res.ok
      ? {
          pairKey,
          srcLang,
          dstLang,
          sourceSig,
          status: 'done',
          text: clipTranslation(res.text),
          updatedAt: finishedAt,
        }
      : {
          pairKey,
          srcLang,
          dstLang,
          sourceSig,
          status: 'error',
          text: '',
          error: res.error,
          updatedAt: finishedAt,
        }

    await update($, translationsAtom, map =>
      trimTranslations({ ...map, [entry.id]: nextRec }),
    )
  } catch (err) {
    if (runtime.inFlight.get(entry.id) !== mySeq) return
    const failedAt = await $.clock.now()
    const rawMsg = err instanceof Error ? err.message : String(err)
    const errMsg = shortLabel(scrubSecret(rawMsg || '翻译调用失败', cfg.apiKey), 64)
    await update($, translationsAtom, map =>
      trimTranslations({
        ...map,
        [entry.id]: {
          pairKey,
          srcLang,
          dstLang,
          sourceSig,
          status: 'error',
          text: '',
          error: errMsg,
          updatedAt: failedAt,
        },
      }),
    )
  } finally {
    if (runtime.inFlight.get(entry.id) === mySeq) {
      runtime.inFlight.delete(entry.id)
      runtime.inFlightSig.delete(entry.id)
    }
  }
}

/** 串行批量翻译当前可见的未翻译思考块 */
// shortcut: caps batch click at 8 entries sequentially to avoid gateway bursts; raise or parallelize if needed
async function translateBatch(
  $: EngineInterface,
  entries: ThoughtEntry[],
  srcLang: LangCode,
  dstLang: TargetLangCode,
): Promise<void> {
  for (const item of entries.slice(0, MAX_BATCH_TRANSLATE)) {
    await translateEntry($, item, srcLang, dstLang, false)
  }
}

/** 若开启了自动翻译，在思考块完成时后台触发翻译 */
async function maybeAutoTranslate(
  $: EngineInterface,
  entry: ThoughtEntry,
): Promise<void> {
  try {
    const prefs = await read($, prefsAtom)
    if (!prefs.autoTranslate) return
    await translateEntry($, entry, prefs.srcLang, prefs.dstLang, false)
  } catch {
    // 自动翻译失败绝不影响主流程
  }
}

/** 启动或热重载后从当前会话历史中回填最近思考块，避免打开时空白 */
async function hydrateFromSession($: EngineInterface): Promise<void> {
  try {
    const existing = await read($, entriesAtom)
    if (existing.length > 0) return

    const now = await $.clock.now()
    const seedEntries: ThoughtEntry[] = []
    const seedAgents: AgentMeta[] = [defaultAgentMeta(MAIN_KEY, now, { status: 'done' })]
    const seenAgentIds = new Set<string>([MAIN_KEY])

    const extractFromMessages = (
      agentKey: string,
      msgs: readonly { role: string; content: readonly { type: string; [k: string]: unknown }[] }[],
    ) => {
      let thoughtCount = 0
      msgs.forEach((msg, mIdx) => {
        if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return
        msg.content.forEach((block, bIdx) => {
          if (block.type === 'thinking' && typeof block.thinking === 'string') {
            const trimmed = block.thinking.trim()
            if (!trimmed) return
            thoughtCount += 1
            const clipped = clipThinking(trimmed)
            seedEntries.push({
              id: `seed:${agentKey}:${mIdx}:${bIdx}`,
              agentKey,
              stepIndex: mIdx,
              kind: 'thinking',
              text: clipped.text,
              charCount: clipped.charCount,
              isStreaming: false,
              updatedAt: now - (msgs.length - mIdx) * 1000,
            })
          }
        })
      })
      return thoughtCount
    }

    const mainMsgs = await $.session.messages({ as: 'api', last: 16 })
    if (Array.isArray(mainMsgs)) {
      seedAgents[0]!.thoughtCount = extractFromMessages(MAIN_KEY, mainMsgs)
    }

    const runningAgents = await $.agent.list()
    if (Array.isArray(runningAgents)) {
      for (const ag of runningAgents.slice(-10)) {
        const safeAgId = sanitizeSingleLine(ag.id).trim()
        if (!safeAgId || seenAgentIds.has(safeAgId)) continue
        seenAgentIds.add(safeAgId)
        const typeSafe = sanitizeSingleLine(ag.type || 'subagent')
        const label = ag.description
          ? `${typeSafe}: ${shortLabel(ag.description)}`
          : `${typeSafe} ${safeAgId.slice(0, 7)}`
        const kind: AgentKind = ag.teammateId ? 'teammate' : 'subagent'
        const status: AgentStatus =
          ag.status === 'running'
            ? 'running'
            : ag.status === 'failed'
              ? 'error'
              : ag.status === 'killed'
                ? 'aborted'
                : 'done'
        let thoughtCount = 0
        try {
          const agMsgs = await $.session.messages({
            agentId: safeAgId,
            as: 'api',
            last: 10,
          })
          if (Array.isArray(agMsgs)) {
            thoughtCount = extractFromMessages(safeAgId, agMsgs)
          }
        } catch {
          // 忽略不可读或 workflow 类子智能体
        }
        seedAgents.push(
          defaultAgentMeta(safeAgId, now, {
            label,
            kind,
            status,
            model: ag.model ?? '',
            thoughtCount,
          }),
        )
      }
    }

    if (seedEntries.length > 0 || seedAgents.length > 1) {
      await update($, agentsAtom, prev => (prev.length > 0 ? prev : seedAgents))
      await update($, entriesAtom, prev =>
        prev.length > 0 ? prev : trimEntries(seedEntries),
      )
    }
  } catch {
    // 静默兜底：历史读取失败不影响实时捕获
  }
}

async function tryOpenPane($: EngineInterface): Promise<boolean> {
  try {
    const opened = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    return opened.isPlaced
  } catch {
    return false
  }
}

export const register: Register = (on, options) => {
  runtime = createRuntime(options)
  let paneOpened = false

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'thinking',
        description: '打开「思考透视」侧边栏（查看主/子智能体实时思考、多语翻译与 API 配置）',
      })
    } catch {
      // 忽略重复注册
    }
    void loadSavedLangPrefs($)
    void ensureApiConfigLoaded($)
    void tryOpenPane($).then(placed => {
      if (placed) paneOpened = true
    })
    void hydrateFromSession($)
    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    if (!paneOpened) {
      void tryOpenPane($).then(placed => {
        if (placed) paneOpened = true
      })
    }
    return next(e)
  })

  on('command.run', { command: 'thinking' }, async $ => {
    paneOpened = await tryOpenPane($)
    return { text: '已打开「思考透视」侧边栏。' }
  })

  on('ui.close', { id: 'thinking-xray' }, async ($, e, next) => {
    clearDrafts()
    try {
      await update($, apiViewAtom, prev => ({
        ...prev,
        isOpen: false,
        notice: '',
        noticeKind: 'idle' as const,
      }))
    } catch {
      // 忽略关闭清理异常
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const res = await next(e)
    try {
      if (res && typeof res === 'object' && 'agentId' in res && res.agentId) {
        const kind: AgentKind = e.workflow
          ? 'workflow'
          : e.isTeammate
            ? 'teammate'
            : 'subagent'
        const rawDesc = e.description || e.subagentType || 'subagent'
        const label = e.workflow
          ? `WF#${e.workflow.agentIndex} ${shortLabel(rawDesc, 18)}`
          : e.isTeammate
            ? `队友 ${shortLabel(rawDesc, 18)}`
            : `${shortLabel(e.subagentType, 10)}: ${shortLabel(rawDesc, 16)}`
        await upsertAgent($, res.agentId, {
          label,
          kind,
          status: 'running',
          model: res.model ?? '',
          workflowRunId: e.workflow?.runId,
          workflowIndex: e.workflow?.agentIndex,
        })
      }
    } catch {
      // 观察者异常绝不阻塞子智能体派生
    }
    return res
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    const agentKey = e.agentId ?? MAIN_KEY
    try {
      await upsertAgent($, agentKey, { status: 'running' })
    } catch {
      // 忽略状态写入错误
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const stream = next(e)
    const agentKey = e.agentId ?? MAIN_KEY
    const buffers = new Map<
      number,
      { text: string; created: boolean; finalized: boolean }
    >()
    const lastFlushed = new Map<number, number>()

    const flushBlock = async (blockIndex: number, isStreaming: boolean) => {
      const buf = buffers.get(blockIndex)
      if (!buf || !buf.text.trim()) return
      if (!isStreaming && buf.finalized) return
      try {
        const now = await $.clock.now()
        const clipped = clipThinking(buf.text)
        const entryId = `${agentKey}:${e.turnId}:${e.index}:${blockIndex}`
        const savedEntry: ThoughtEntry = {
          id: entryId,
          agentKey,
          stepIndex: e.index,
          kind: 'thinking',
          text: clipped.text,
          charCount: clipped.charCount,
          isStreaming,
          updatedAt: now,
        }
        const isNew = await upsertEntry($, savedEntry)
        await upsertAgent(
          $,
          agentKey,
          {
            status: isStreaming ? 'thinking' : 'running',
            model: e.model,
          },
          isNew ? { thoughtDelta: 1 } : undefined,
        )
        buf.created = true
        lastFlushed.set(blockIndex, now)
        if (!isStreaming) {
          buf.finalized = true
          // 后台触发自动翻译，不阻塞模型流式输出
          void maybeAutoTranslate($, savedEntry)
        }
      } catch {
        // 状态更新失败不能中断模型流
      }
    }

    const flushAll = async (isStreaming: boolean) => {
      for (const blockIndex of buffers.keys()) {
        await flushBlock(blockIndex, isStreaming)
      }
    }

    try {
      while (true) {
        const item = await stream.next()
        if (item.done) {
          return item.value
        }
        const chunk = item.value
        if (chunk.kind === 'thinking' && chunk.text) {
          const prev = buffers.get(chunk.index) ?? {
            text: '',
            created: false,
            finalized: false,
          }
          prev.text += chunk.text
          prev.finalized = false
          buffers.set(chunk.index, prev)

          try {
            const now = await $.clock.now()
            const prevTime = lastFlushed.get(chunk.index) ?? 0
            if (!prev.created || now - prevTime >= FLUSH_INTERVAL_MS) {
              await flushBlock(chunk.index, true)
            }
          } catch {
            // 忽略节流检查异常
          }
        } else if (chunk.kind === 'tool') {
          await flushAll(false)
          try {
            const now = await $.clock.now()
            const toolName = shortLabel(chunk.name || 'tool', 64)
            const toolEntryId = `tool:${agentKey}:${e.turnId}:${e.index}:${chunk.id || chunk.index}`
            const isNew = await upsertEntry($, {
              id: toolEntryId,
              agentKey,
              stepIndex: e.index,
              kind: 'tool',
              text: toolName,
              charCount: toolName.length,
              isStreaming: false,
              updatedAt: now,
            })
            await upsertAgent(
              $,
              agentKey,
              { status: 'running', model: e.model },
              isNew ? { toolDelta: 1 } : undefined,
            )
          } catch {
            // 忽略工具记录异常
          }
        } else if (chunk.kind === 'text' || chunk.kind === 'stop') {
          if (buffers.size > 0) {
            await flushAll(false)
          }
        }

        yield chunk
      }
    } finally {
      if (buffers.size > 0) {
        await flushAll(false)
      }
    }
  })

  // 兜底：若某些思考块未通过 turn.step 流式到达（如非流式响应或热重载间隙），从持久化响应行补采
  on('session.append', { door: 'response' }, async ($, e, next) => {
    const res = await next(e)
    try {
      if (e.message.type === 'assistant' && Array.isArray(e.message.content)) {
        const agentKey = e.agentId ?? MAIN_KEY
        const existing = await read($, entriesAtom)
        const now = await $.clock.now()
        for (let i = 0; i < e.message.content.length; i++) {
          const block = e.message.content[i]
          if (
            block &&
            block.type === 'thinking' &&
            typeof block.thinking === 'string' &&
            block.thinking.trim()
          ) {
            const clipped = clipThinking(block.thinking)
            const headSig = safeSlice(clipped.text, 0, 80)
            const duplicate = existing.some(item => {
              if (item.agentKey !== agentKey || item.kind !== 'thinking') {
                return false
              }
              if (item.text === clipped.text) return true
              if (headSig.length >= 24 && item.text.startsWith(headSig)) {
                return true
              }
              // 反向匹配：流式节流期间已落盘的短前缀条目属于同一思考块
              const trimmedItem = item.text.trim()
              if (
                trimmedItem.length > 0 &&
                (item.isStreaming || now - item.updatedAt < 60000) &&
                clipped.text.startsWith(trimmedItem)
              ) {
                return true
              }
              return false
            })
            if (!duplicate) {
              const savedEntry: ThoughtEntry = {
                id: `append:${agentKey}:${e.uuid}:${i}`,
                agentKey,
                stepIndex: 0,
                kind: 'thinking',
                text: clipped.text,
                charCount: clipped.charCount,
                isStreaming: false,
                updatedAt: now,
              }
              const isNew = await upsertEntry($, savedEntry)
              if (isNew) {
                await upsertAgent($, agentKey, {}, { thoughtDelta: 1 })
                void maybeAutoTranslate($, savedEntry)
              }
            }
          }
        }
      }
    } catch {
      // 忽略兜底补采异常
    }
    return res
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const agentKey = e.agentId ?? MAIN_KEY
    const status: AgentStatus =
      e.reason === 'aborted'
        ? 'aborted'
        : e.reason === 'error' || e.reason === 'refusal'
          ? 'error'
          : 'done'
    try {
      await upsertAgent($, agentKey, { status })
      await update($, entriesAtom, list =>
        list.some(item => item.agentKey === agentKey && item.isStreaming)
          ? list.map(item =>
              item.agentKey === agentKey && item.isStreaming
                ? { ...item, isStreaming: false }
                : item,
            )
          : list,
      )
    } catch {
      // 忽略收尾状态写入异常
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    const { Box, Button, Input, Select, Text } = $.ui.resolve(e)
    const agents = await read($, agentsAtom)
    const entries = await read($, entriesAtom)
    const prefs = await read($, prefsAtom)
    const apiView = await read($, apiViewAtom)
    const translations = await read($, translationsAtom)

    const currentPairKey = makePairKey(prefs.srcLang, prefs.dstLang)
    const dstLabel = langMeta(prefs.dstLang).label
    const agentMap = new Map(agents.map(a => [a.id, a]))
    const thinkingAgents = agents.filter(a => a.status === 'thinking')
    const activeAgents = agents.filter(
      a => a.status === 'thinking' || a.status === 'running',
    )

    // 桌面端最小化 widget 视图：一眼看清当前谁在思考（已有当前目标语言译文时优先展示译文摘要）
    if (e.props.placement === 'widget') {
      const latestThought = [...entries]
        .reverse()
        .find(item => item.kind === 'thinking')
      const latestAgent = latestThought
        ? agentMap.get(latestThought.agentKey)?.label ?? latestThought.agentKey
        : ''
      const latestTr = latestThought ? translations[latestThought.id] : undefined
      const widgetText =
        latestThought &&
        latestTr &&
        latestTr.pairKey === currentPairKey &&
        latestTr.status === 'done' &&
        prefs.transMode !== 'original'
          ? latestTr.text
          : latestThought?.text
      return (
        <Box flexDirection="column" gap="xs">
          <Text weight="semibold" color="claude">
            思考透视 ·{' '}
            {thinkingAgents.length > 0
              ? `${thinkingAgents.length} 个思考中`
              : activeAgents.length > 0
                ? `${activeAgents.length} 个运行中`
                : `${entries.filter(x => x.kind === 'thinking').length} 条思考`}
          </Text>
          <Text dimColor>
            {latestThought && widgetText
              ? `[${sanitizeSingleLine(latestAgent)}] ${firstLinePreview(widgetText, 48)}`
              : '等待主/子智能体思考输出…'}
          </Text>
        </Box>
      )
    }

    // 过滤目标若已不在列表则回退到 all
    const selected =
      prefs.selectedAgent === 'all' || agentMap.has(prefs.selectedAgent)
        ? prefs.selectedAgent
        : 'all'

    // 智能体排序：主智能体优先，其次正在思考/运行中，其次按最近更新倒序
    const sortedAgents = [...agents].sort((a, b) => {
      if (a.id === MAIN_KEY && b.id !== MAIN_KEY) return -1
      if (b.id === MAIN_KEY && a.id !== MAIN_KEY) return 1
      const aActive = a.status === 'thinking' || a.status === 'running' ? 1 : 0
      const bActive = b.status === 'thinking' || b.status === 'running' ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return b.updatedAt - a.updatedAt
    })

    // 倒序展示（最新/正在流式思考的内容永远置顶，无需手动滚动追底）
    const visibleEntries = [...entries]
      .filter(item => {
        if (selected !== 'all' && item.agentKey !== selected) return false
        if (!prefs.showTools && item.kind === 'tool') return false
        return true
      })
      .reverse()
      .slice(0, MAX_RENDERING_ENTRIES)

    // 判断某条目是否存在未完成/失败/残留 pending 的翻译，供批量计数
    const isPendingStuck = (entryId: string) =>
      !runtime.inFlight.has(entryId)

    const untranslatedVisible = visibleEntries.filter(item => {
      if (item.kind !== 'thinking' || item.isStreaming) return false
      const tr = translations[item.id]
      if (!tr || tr.pairKey !== currentPairKey) return true
      if (tr.sourceSig !== makeSourceSig(item)) return true
      if (tr.status === 'error') return true
      if (tr.status === 'pending' && isPendingStuck(item.id)) return true
      return false
    })

    const totalThoughts = entries.filter(x => x.kind === 'thinking').length
    const expandedSet = new Set(prefs.expandedIds)

    const effectiveMode = apiView.draftMode
    const effectiveUrlValue = sanitizeSingleLine(
      runtime.draftBaseUrl ?? apiView.baseUrl,
    ).trim()
    const effectiveModelValue = sanitizeSingleLine(
      runtime.draftModel ?? apiView.model,
    ).trim()
    const apiBtnLabel =
      apiView.mode === 'builtin'
        ? apiView.model
          ? `⚙ API(${shortLabel(shortModel(apiView.model), 12)})`
          : '⚙ API(内置)'
        : `⚙ ${apiModeShortLabel(apiView.mode)}${apiView.model ? `:${shortLabel(shortModel(apiView.model), 12)}` : ''}`

    const toggleExpand = (id: string) =>
      update($, prefsAtom, prev => {
        const has = prev.expandedIds.includes(id)
        return {
          ...prev,
          expandedIds: has
            ? prev.expandedIds.filter(x => x !== id)
            : [...prev.expandedIds.slice(-30), id],
        }
      })

    const clearAll = async () => {
      runtime.inFlight.clear()
      runtime.inFlightSig.clear()
      await update($, entriesAtom, () => [])
      await update($, translationsAtom, () => ({}))
      await update($, agentsAtom, prev =>
        prev
          .filter(a => a.status === 'thinking' || a.status === 'running')
          .map(a => ({ ...a, thoughtCount: 0, toolCount: 0 })),
      )
      await update($, prefsAtom, prev => ({
        ...prev,
        selectedAgent: 'all',
        expandedIds: [],
      }))
    }

    // 渲染字符预算：确保展开卡片 + 双语总文本严格低于引擎 100,000 字符上限
    let renderTextBudget = MAX_RENDER_TEXT_BUDGET
    let thinkingShownIndex = 0

    return (
      <Box flexDirection="column" gap="sm">
        {/* 顶栏状态与快捷控制 */}
        <Box flexDirection="row" flexWrap="wrap" justifyContent="space-between" gap="xs">
          <Box flexDirection="row" gap="xs">
            <Text weight="semibold" color="claude">
              思考透视
            </Text>
            <Text color={thinkingAgents.length > 0 ? 'planMode' : 'subtle'}>
              {thinkingAgents.length > 0
                ? `◉ ${thinkingAgents.length} 思考中`
                : activeAgents.length > 0
                  ? `● ${activeAgents.length} 运行中`
                  : `共 ${totalThoughts} 条思考`}
            </Text>
          </Box>
          <Box flexDirection="row" flexWrap="wrap" gap="xs">
            <Button
              key="toggle-api-settings"
              variant={apiView.isOpen ? 'primary' : 'secondary'}
              dimColor={!apiView.isOpen && apiView.mode === 'builtin'}
              onPress={async () => {
                if (apiView.isOpen) {
                  clearDrafts()
                  runtime.noticeSeq += 1
                  await update($, apiViewAtom, prev => ({
                    ...prev,
                    isOpen: false,
                    notice: '',
                    noticeKind: 'idle' as const,
                  }))
                } else {
                  await ensureApiConfigLoaded($)
                  await update($, apiViewAtom, prev =>
                    buildApiViewSnapshot(prev, {
                      isOpen: true,
                      notice: '',
                      noticeKind: 'idle' as const,
                      formRev: prev.formRev + 1,
                    }),
                  )
                }
              }}
            >
              {apiView.isOpen ? '收起API' : apiBtnLabel}
            </Button>
            <Button
              key="toggle-tools"
              dimColor={!prefs.showTools}
              onPress={() =>
                update($, prefsAtom, prev => ({
                  ...prev,
                  showTools: !prev.showTools,
                }))
              }
            >
              {prefs.showTools ? '含工具' : '仅思考'}
            </Button>
            <Button
              key="toggle-expand-all"
              dimColor={!prefs.expandAll}
              onPress={() =>
                update($, prefsAtom, prev => ({
                  ...prev,
                  expandAll: !prev.expandAll,
                  expandedIds: [],
                }))
              }
            >
              {prefs.expandAll ? '仅展最新' : '全部展开'}
            </Button>
            <Button key="clear-all" dimColor onPress={clearAll}>
              清空
            </Button>
          </Box>
        </Box>

        {/* 可折叠的自定义翻译 API / Key / 模型配置面板 */}
        {apiView.isOpen && (
          <Box
            flexDirection="column"
            gap="xs"
            borderStyle="round"
            borderColor="claude"
            paddingX="sm"
            paddingY="xs"
          >
            <Box flexDirection="row" justifyContent="space-between" gap="xs">
              <Text weight="semibold" color="claude">
                翻译模型与 API 配置
              </Text>
              <Text dimColor size="caption">
                {apiView.hasKey
                  ? `Key: ${apiView.keyMask} (${
                      apiView.keySource === 'keychain'
                        ? '密钥链'
                        : '本次会话内存'
                    })`
                  : 'Key: 未设置'}
              </Text>
            </Box>

            <Select
              key="cfg-api-mode"
              label="接口协议"
              value={effectiveMode}
              options={API_MODE_OPTIONS}
              onSelect={value => {
                if (!isApiMode(value)) return
                void setDraftApiMode($, value)
              }}
            />

            {e.surface === 'mobile' && (
              <Text dimColor size="caption">
                当前: {apiModeShortLabel(apiView.mode)} ·{' '}
                {apiView.baseUrl || '(未设置地址)'} ·{' '}
                {apiView.model || '(默认模型)'}
              </Text>
            )}

            {effectiveMode !== 'builtin' && (
              <Input
                key="cfg-base-url"
                label="API 地址"
                placeholder={
                  effectiveMode === 'openai'
                    ? 'https://api.openai.com/v1 或 http://127.0.0.1:11434/v1'
                    : 'https://api.anthropic.com 或自建 /v1/messages 地址'
                }
                value={effectiveUrlValue}
                submitLabel="保存"
                onInput={val => {
                  runtime.draftBaseUrl = sanitizeSingleLine(val)
                }}
                onSubmit={val => {
                  runtime.draftBaseUrl = sanitizeSingleLine(val)
                  void savePanelApiConfig($, { baseUrl: val })
                }}
              />
            )}

            {effectiveMode !== 'builtin' && (
              <Input
                key="cfg-api-key"
                label="API Key"
                placeholder={
                  apiView.hasKey
                    ? `已配置 (${apiView.keyMask})，输入新 Key 覆盖（仅存当前会话内存，不落盘）`
                    : '输入 API Key（仅存当前会话内存；免鉴权本地服务可留空）'
                }
                submitLabel="保存"
                onInput={val => {
                  runtime.draftApiKey = sanitizeSingleLine(val).trim()
                }}
                onSubmit={val => {
                  const clean = sanitizeSingleLine(val).trim()
                  runtime.draftApiKey = clean
                  void savePanelApiConfig(
                    $,
                    clean ? { apiKey: clean } : {},
                  )
                }}
              />
            )}

            <Input
              key="cfg-model"
              label="模型名称"
              placeholder={
                effectiveMode === 'builtin'
                  ? '留空默认 haiku，或填 sonnet / 完整模型 ID'
                  : effectiveMode === 'openai'
                    ? '如 gpt-4o-mini / deepseek-chat / qwen-turbo'
                    : '如 claude-haiku-4-5 / claude-sonnet-4-6'
              }
              value={effectiveModelValue}
              submitLabel="保存"
              onInput={val => {
                runtime.draftModel = sanitizeSingleLine(val)
              }}
              onSubmit={val => {
                runtime.draftModel = sanitizeSingleLine(val)
                void savePanelApiConfig($, { model: val })
              }}
            />

            <Box flexDirection="row" flexWrap="wrap" gap="xs">
              <Button
                key="cfg-save"
                variant="primary"
                onPress={() => savePanelApiConfig($, {})}
              >
                保存配置
              </Button>
              <Button key="cfg-test" onPress={() => testApiConnection($)}>
                测试连接
              </Button>
              {(effectiveMode !== 'builtin' && apiView.hasKey) && (
                <Button
                  key="cfg-clear-key"
                  dimColor
                  onPress={() => clearPanelApiKey($)}
                >
                  清除 Key
                </Button>
              )}
              <Button
                key="cfg-reset"
                dimColor
                onPress={() => resetApiToBuiltin($)}
              >
                恢复默认
              </Button>
            </Box>

            {apiView.notice ? (
              <Text
                color={
                  apiView.noticeKind === 'error'
                    ? 'error'
                    : apiView.noticeKind === 'ok'
                      ? 'success'
                      : 'planMode'
                }
                size="caption"
              >
                {apiView.notice}
              </Text>
            ) : (
              <Text dimColor size="caption">
                面板 Key 仅存当前会话内存；跨会话密钥链托管请运行: echo {'{"apiKey":"..."}'} | claude plugin configure thinking-xray --values-stdin
              </Text>
            )}
          </Box>
        )}

        {/* 自选语言翻译控制栏 */}
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" gap="xs">
          <Select
            key="src-lang"
            label="源"
            value={prefs.srcLang}
            options={SRC_LANG_SELECT_OPTIONS}
            onSelect={value => {
              if (!isLangCode(value)) return
              void updateLangPrefs($, prev => {
                const nextDst: TargetLangCode =
                  value !== 'auto' && value === prev.dstLang
                    ? prev.srcLang !== 'auto' && prev.srcLang !== value
                      ? prev.srcLang
                      : value === 'zh'
                        ? 'en'
                        : 'zh'
                    : prev.dstLang
                return { ...prev, srcLang: value, dstLang: nextDst }
              })
            }}
          />
          <Button
            key="swap-lang"
            plain
            dimColor
            onPress={() => {
              void updateLangPrefs($, prev => {
                if (prev.srcLang !== 'auto') {
                  return {
                    ...prev,
                    srcLang: prev.dstLang,
                    dstLang: prev.srcLang,
                  }
                }
                const nextSrc: TargetLangCode = prev.dstLang
                const nextDst: TargetLangCode =
                  prev.dstLang === 'zh' ? 'en' : 'zh'
                return { ...prev, srcLang: nextSrc, dstLang: nextDst }
              })
            }}
          >
            ⇄
          </Button>
          <Select
            key="dst-lang"
            label="译"
            value={prefs.dstLang}
            options={DST_LANG_SELECT_OPTIONS}
            onSelect={value => {
              if (!isTargetLangCode(value)) return
              void updateLangPrefs($, prev => {
                const nextSrc: LangCode =
                  prev.srcLang !== 'auto' && prev.srcLang === value
                    ? prev.dstLang
                    : prev.srcLang
                return { ...prev, srcLang: nextSrc, dstLang: value }
              })
            }}
          />
          <Button
            key="toggle-auto-translate"
            variant={prefs.autoTranslate ? 'primary' : 'secondary'}
            dimColor={!prefs.autoTranslate}
            onPress={() => {
              void updateLangPrefs($, prev => ({
                ...prev,
                autoTranslate: !prev.autoTranslate,
              }))
            }}
          >
            {prefs.autoTranslate ? '自动译:开' : '自动译:关'}
          </Button>
          <Button
            key="cycle-trans-mode"
            dimColor={prefs.transMode === 'original'}
            onPress={() => {
              void updateLangPrefs($, prev => ({
                ...prev,
                transMode: nextTransMode(prev.transMode),
              }))
            }}
          >
            {transModeLabel(prefs.transMode)}
          </Button>
          <Button
            key="translate-visible"
            dimColor={untranslatedVisible.length === 0}
            onPress={() => {
              if (untranslatedVisible.length === 0) return
              if (prefs.transMode === 'original') {
                void updateLangPrefs($, prev => ({
                  ...prev,
                  transMode: 'bilingual',
                }))
              }
              void translateBatch(
                $,
                untranslatedVisible,
                prefs.srcLang,
                prefs.dstLang,
              )
            }}
          >
            {untranslatedVisible.length > 0
              ? `全译(${untranslatedVisible.length})`
              : '已全译'}
          </Button>
        </Box>

        {/* 智能体筛选标签栏（主智能体 + 所有子智能体 / Workflow 子智能体） */}
        <Box flexDirection="row" flexWrap="wrap" gap="xs">
          <Button
            key="filter-all"
            variant={selected === 'all' ? 'primary' : 'secondary'}
            onPress={() =>
              update($, prefsAtom, prev => ({ ...prev, selectedAgent: 'all' }))
            }
          >
            全部 ({totalThoughts})
          </Button>
          {sortedAgents.slice(0, 12).map(ag => (
            <Button
              key={`filter-agent-${sanitizeSingleLine(ag.id)}`}
              variant={selected === ag.id ? 'primary' : 'secondary'}
              dimColor={ag.status === 'done' && selected !== ag.id}
              onPress={() =>
                update($, prefsAtom, prev => ({
                  ...prev,
                  selectedAgent: ag.id,
                }))
              }
            >
              {statusIcon(ag.status)} {sanitizeSingleLine(ag.label)} (
              {ag.thoughtCount})
            </Button>
          ))}
        </Box>

        {/* 思考与工具流正文 */}
        {visibleEntries.length === 0 ? (
          <Box borderStyle="round" borderDimColor paddingX="sm" paddingY="xs">
            <Text dimColor>
              暂无捕获记录。发送下一条消息或触发子智能体/Workflow 时，思考过程会在此实时流式展开。
            </Text>
          </Box>
        ) : (
          <Box flexDirection="column" gap="xs">
            {visibleEntries.map(entry => {
              const ag = agentMap.get(entry.agentKey)
              const agLabel = sanitizeSingleLine(
                ag?.label ??
                  (entry.agentKey === MAIN_KEY
                    ? '主智能体'
                    : `子智能体 ${entry.agentKey.slice(0, 7)}`),
              )
              const badge = ag
                ? kindBadge(ag.kind)
                : entry.agentKey === MAIN_KEY
                  ? '主'
                  : '子'

              if (entry.kind === 'tool') {
                return (
                  <Text key={entry.id} dimColor>
                    ↳ [{badge}:{agLabel}] 工具调用:{' '}
                    {sanitizeSingleLine(entry.text)}
                  </Text>
                )
              }

              const currentIdx = thinkingShownIndex
              thinkingShownIndex += 1
              const defaultOpen =
                entry.isStreaming || prefs.expandAll || currentIdx < 2
              const wantOpen = expandedSet.has(entry.id)
                ? !defaultOpen
                : defaultOpen

              const rawTr = translations[entry.id]
              const trMatched =
                rawTr &&
                rawTr.pairKey === currentPairKey &&
                rawTr.sourceSig === makeSourceSig(entry)
                  ? rawTr
                  : undefined
              const stuckPending =
                trMatched?.status === 'pending' && isPendingStuck(entry.id)
              const isStreamingPending =
                trMatched?.status === 'pending' && !stuckPending
              const effectiveTr =
                stuckPending || trMatched?.status === 'error'
                  ? undefined
                  : trMatched

              const modelTag = ag?.model
                ? ` · ${shortModel(ag.model)}`
                : ''

              // 计算展开卡片所需文本量；若超出总预算则自动折叠旧卡片以保护 100,000 字符上限
              const willShowTranslation =
                effectiveTr?.status === 'done' && prefs.transMode !== 'original'
              const willShowOriginal =
                !willShowTranslation || prefs.transMode === 'bilingual'
              const neededChars =
                (willShowTranslation ? effectiveTr!.text.length + 40 : 0) +
                (willShowOriginal ? entry.text.length + 30 : 60)
              const budgetExceeded =
                wantOpen && neededChars > 1200 && renderTextBudget < neededChars
              const isOpen = wantOpen && !budgetExceeded
              if (isOpen) {
                renderTextBudget = Math.max(0, renderTextBudget - neededChars)
              }

              const collapsedPreviewText =
                effectiveTr?.status === 'done' && prefs.transMode !== 'original'
                  ? effectiveTr.text
                  : entry.text

              return (
                <Box
                  key={entry.id}
                  flexDirection="column"
                  borderStyle="round"
                  borderColor={
                    entry.isStreaming
                      ? 'planMode'
                      : ag?.kind === 'workflow'
                        ? 'claude'
                        : ag?.kind === 'subagent' || ag?.kind === 'teammate'
                          ? 'ide'
                          : 'promptBorder'
                  }
                  borderDimColor={!entry.isStreaming && !isOpen}
                  paddingX="sm"
                >
                  <Box
                    flexDirection="row"
                    justifyContent="space-between"
                    gap="xs"
                  >
                    <Button
                      key={`toggle-${entry.id}`}
                      plain
                      onPress={() => toggleExpand(entry.id)}
                    >
                      <Text
                        weight="semibold"
                        color={
                          entry.isStreaming
                            ? 'planMode'
                            : ag?.kind === 'main'
                              ? 'claude'
                              : 'ide'
                        }
                      >
                        {isOpen ? '▾' : '▸'}{' '}
                        {entry.isStreaming ? '◉ 思考中' : `[${badge}]`}{' '}
                        {agLabel}
                      </Text>
                      <Text dimColor>
                        {' '}
                        · Step {entry.stepIndex + 1} · {entry.charCount}字
                        {modelTag}
                      </Text>
                    </Button>

                    {!entry.isStreaming && (
                      <Button
                        key={`tr-${entry.id}`}
                        plain
                        dimColor={effectiveTr?.status === 'done'}
                        onPress={() => {
                          if (prefs.transMode === 'original') {
                            void updateLangPrefs($, prev => ({
                              ...prev,
                              transMode: 'bilingual',
                            }))
                          }
                          if (!isOpen) {
                            void toggleExpand(entry.id)
                          }
                          void translateEntry(
                            $,
                            entry,
                            prefs.srcLang,
                            prefs.dstLang,
                            effectiveTr?.status === 'done',
                          )
                        }}
                      >
                        {isStreamingPending
                          ? '译中…'
                          : trMatched?.status === 'error' || stuckPending
                            ? '重试'
                            : effectiveTr?.status === 'done'
                              ? '重译'
                              : '译'}
                      </Button>
                    )}
                  </Box>

                  {isOpen ? (
                    <Box flexDirection="column" gap="xs" paddingTop="xs">
                      {isStreamingPending && (
                        <Text color="planMode">正在翻译为 {dstLabel}…</Text>
                      )}
                      {trMatched?.status === 'error' && (
                        <Text color="error">
                          翻译失败：{trMatched.error ?? '未知错误'}
                        </Text>
                      )}
                      {budgetExceeded && (
                        <Text dimColor size="caption">
                          （已超出单次渲染预算，点击卡片标题展开单条查看）
                        </Text>
                      )}
                      {willShowTranslation ? (
                        <Box flexDirection="column" gap="xs">
                          <Text color="claude" size="caption">
                            译文（{dstLabel}）
                          </Text>
                          <Text>{effectiveTr!.text}</Text>
                          {prefs.transMode === 'bilingual' && (
                            <Box flexDirection="column" paddingTop="xs">
                              <Text dimColor size="caption">
                                原文
                              </Text>
                              <Text dimColor>{entry.text}</Text>
                            </Box>
                          )}
                        </Box>
                      ) : (
                        <Text>{entry.text}</Text>
                      )}
                    </Box>
                  ) : (
                    <Text dimColor>
                      {firstLinePreview(collapsedPreviewText, 72)}
                    </Text>
                  )}
                </Box>
              )
            })}
          </Box>
        )}
      </Box>
    )
  })
}
