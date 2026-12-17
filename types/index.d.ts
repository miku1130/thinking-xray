export type AgentKind = 'main' | 'subagent' | 'workflow' | 'teammate'

export type AgentStatus = 'thinking' | 'running' | 'done' | 'aborted' | 'error'

export type LangCode =
  | 'auto'
  | 'zh'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'es'
  | 'ru'

export type TargetLangCode = Exclude<LangCode, 'auto'>

export type TranslationDisplayMode = 'bilingual' | 'translated' | 'original'

export type ApiMode = 'builtin' | 'openai' | 'anthropic'

export type ApiKeySource = 'none' | 'panel' | 'keychain'

export type AgentMeta = {
  id: string
  label: string
  kind: AgentKind
  status: AgentStatus
  model: string
  workflowRunId?: string
  workflowIndex?: number
  thoughtCount: number
  toolCount: number
  updatedAt: number
}

export type ThoughtEntry = {
  id: string
  agentKey: string
  stepIndex: number
  kind: 'thinking' | 'tool'
  text: string
  charCount: number
  isStreaming: boolean
  updatedAt: number
}

export type TranslationRecord = {
  pairKey: string
  srcLang: LangCode
  dstLang: TargetLangCode
  sourceSig: string
  status: 'pending' | 'done' | 'error'
  text: string
  error?: string
  updatedAt: number
}

export type ViewPrefs = {
  selectedAgent: string
  showTools: boolean
  expandedIds: string[]
  expandAll: boolean
  srcLang: LangCode
  dstLang: TargetLangCode
  autoTranslate: boolean
  transMode: TranslationDisplayMode
}

/** 仅存放非敏感 API 配置视图状态；原始 API Key 绝不进入 PluginState */
export type ApiPanelView = {
  isOpen: boolean
  mode: ApiMode
  draftMode: ApiMode
  baseUrl: string
  model: string
  hasKey: boolean
  keyMask: string
  keySource: ApiKeySource
  notice: string
  noticeKind: 'idle' | 'ok' | 'error' | 'testing'
  formRev: number
}

declare module 'claude-code' {
  interface PluginState {
    'thinking-xray': {
      agents: Shaped<AgentMeta[]>
      entries: Shaped<ThoughtEntry[]>
      prefs: Shaped<ViewPrefs>
      translations: Shaped<Record<string, TranslationRecord>>
      apiView: Shaped<ApiPanelView>
    }
  }
}
