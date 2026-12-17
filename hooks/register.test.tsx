import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'thinking-xray',
  component: 'Pane',
  requestId: 'thinking-xray',
  props: {
    title: '思考透视',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 24 },
    view: {},
  },
} as const

const EMPTY_USAGE = {
  input_tokens: 10,
  output_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
} as const

function setupBase(on: On, capturedStore?: unknown[]) {
  if (capturedStore) {
    on('store.get', () => ({ value: undefined }))
    on('store.set', (_, e) => {
      capturedStore.push(e.value)
      return { value: undefined }
    })
    on('store.delete', () => ({ value: undefined }))
  } else {
    mock.store(on)
  }
  on('command.register', () => ({ value: { command: 'thinking' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: [] }))
  on('session.model', () => ({ value: 'fallback-session-model' }))
  on('agent.list', () => ({ value: [] }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
}

test('实时流式捕获主智能体思考与工具调用，并完整透传 turn.step 结果', async ($, on) => {
  setupBase(on)
  let now = 1000
  on('clock.now', () => ({ value: (now += 300) }))
  on('turn.step', async function* (_, e) {
    yield { kind: 'thinking', index: 0, text: '先检查配置文件结构，' }
    yield { kind: 'thinking', index: 0, text: '再决定最小修改方案。' }
    yield { kind: 'tool', index: 1, id: 'tu_1', name: 'Read' }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '已检查',
      toolUses: [{ name: 'Read', input: { file_path: 'settings.json' } }],
      stopReason: 'tool_use',
      usage: null,
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: '帮我看看配置', turnId: 't1' })

  const stepStream = $.turn.step({
    turnId: 't1',
    index: 0,
    model: 'claude-sonnet-4-6',
    messageCount: 1,
  })
  const seenKinds: string[] = []
  let result: { answer: string } | undefined
  while (true) {
    const it = await stepStream.next()
    if (it.done) {
      result = it.value
      break
    }
    seenKinds.push(it.value.kind)
  }
  expect(seenKinds).toEqual(['thinking', 'thinking', 'tool'])
  expect(result?.answer).toBe('已检查')

  for (const surface of ['desktop', 'terminal', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const thought = await ui.find({ type: 'Text', text: /再决定最小修改方案/ })
    expect(thought?.text).toContain('先检查配置文件结构')
    const toolRow = await ui.find({ type: 'Text', text: /工具调用: Read/ })
    expect(toolRow?.text).toContain('Read')
    await ui.unmount()
  }
})

test('同时捕获普通子智能体与 Workflow 子智能体思考并支持按智能体筛选', async ($, on) => {
  setupBase(on)
  let now = 2000
  on('clock.now', () => ({ value: (now += 300) }))
  on('agent.spawn', (_, e) => ({
    model: 'claude-opus-4-6',
    agentId: e.workflow ? 'wf_agent_1' : 'sub_agent_1',
  }))
  on('turn.step', async function* (_, e) {
    const text =
      e.agentId === 'wf_agent_1'
        ? 'Workflow子智能体正在验证仓库源码'
        : 'Explore子智能体正在扫描目录'
    yield { kind: 'thinking', index: 0, text }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn',
      usage: null,
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  await $.agent.spawn({
    tool_use_id: 'tu_sub',
    prompt: 'scan files',
    description: '扫描项目文件',
    subagentType: 'Explore',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-4-6',
    background: true,
    fork: false,
  })
  const s1 = $.turn.step({
    turnId: 't_sub',
    index: 0,
    model: 'claude-opus-4-6',
    messageCount: 1,
    agentId: 'sub_agent_1',
  })
  for await (const _ of s1) {
    // consume stream
  }
  await s1.result

  await $.agent.spawn({
    tool_use_id: 'tu_wf',
    prompt: 'verify repo',
    description: 'verify:claude-code-log',
    subagentType: 'general-purpose',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-4-6',
    background: true,
    fork: false,
    workflow: { runId: 'wf_test123', agentIndex: 1 },
  })
  const s2 = $.turn.step({
    turnId: 't_wf',
    index: 0,
    model: 'claude-opus-4-6',
    messageCount: 1,
    agentId: 'wf_agent_1',
  })
  for await (const _ of s2) {
    // consume stream
  }
  await s2.result

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(
    (await ui.find({ type: 'Text', text: /Workflow子智能体正在验证仓库源码/ }))
      ?.text,
  ).toContain('Workflow子智能体')
  expect(
    (await ui.find({ type: 'Text', text: /Explore子智能体正在扫描目录/ }))?.text,
  ).toContain('Explore子智能体')

  await ui.press({ key: 'filter-agent-wf_agent_1' })
  expect(
    (await ui.find({ type: 'Text', text: /Workflow子智能体正在验证仓库源码/ }))
      ?.text,
  ).toBeTruthy()
  expect(
    await ui.find({ type: 'Text', text: /Explore子智能体正在扫描目录/ }),
  ).toBeUndefined()
  await ui.unmount()
})

test('支持自选任意语言互译、语言互换与双语/仅译/原文切换', async ($, on) => {
  setupBase(on)
  let now = 3000
  on('clock.now', () => ({ value: (now += 300) }))
  const prompts: string[] = []
  on('model.complete', (_, e) => {
    prompts.push(e.prompt)
    if (e.prompt.includes('into Japanese (ja)')) {
      return {
        value: {
          isAnswered: true as const,
          text: 'まず設定ファイルの構造を確認する。',
          usage: EMPTY_USAGE,
          model: e.model,
        },
      }
    }
    return {
      value: {
        isAnswered: true as const,
        text: 'First check the config file structure.',
        usage: EMPTY_USAGE,
        model: e.model,
      },
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.append({
    door: 'response',
    origin: { kind: 'model', model: 'claude-opus-4-6' },
    uuid: 'u_tr_1',
    message: {
      type: 'assistant',
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Check config file structure first.' },
      ],
    },
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.select({ key: 'src-lang', value: 'en' })
  await ui.select({ key: 'dst-lang', value: 'ja' })

  await ui.press({ key: 'tr-append:main:u_tr_1:0' })
  expect(prompts[0]).toContain('English (en)')
  expect(prompts[0]).toContain('Japanese (ja)')

  expect(
    (await ui.find({ type: 'Text', text: /まず設定ファイルの構造を確認する/ }))
      ?.text,
  ).toBeTruthy()
  expect(
    (
      await ui.find({
        type: 'Text',
        text: /Check config file structure first/,
      })
    )?.text,
  ).toBeTruthy()

  await ui.press({ key: 'cycle-trans-mode' })
  expect(
    (await ui.find({ type: 'Text', text: /まず設定ファイルの構造を確認する/ }))
      ?.text,
  ).toBeTruthy()
  expect(
    await ui.find({ type: 'Text', text: /Check config file structure first/ }),
  ).toBeUndefined()

  await ui.press({ key: 'cycle-trans-mode' })
  expect(
    await ui.find({ type: 'Text', text: /まず設定ファイルの構造を確認する/ }),
  ).toBeUndefined()
  expect(
    (
      await ui.find({
        type: 'Text',
        text: /Check config file structure first/,
      })
    )?.text,
  ).toBeTruthy()

  await ui.press({ key: 'swap-lang' })
  await ui.press({ key: 'tr-append:main:u_tr_1:0' })
  expect(prompts[1]).toContain('Japanese (ja)')
  expect(prompts[1]).toContain('English (en)')
  expect(
    (
      await ui.find({
        type: 'Text',
        text: /First check the config file structure/,
      })
    )?.text,
  ).toBeTruthy()

  await ui.unmount()
})

test('插件面板内配置自定义 OpenAI 兼容 API/Key/模型并测试连接与翻译，且不回显明文 Key', async ($, on) => {
  const capturedStore: unknown[] = []
  setupBase(on, capturedStore)
  let now = 3500
  on('clock.now', () => ({ value: (now += 150) }))

  const fakeKey = 'test-openai-demo-token-987654'
  const requests: { url: string; headers?: Record<string, string>; body?: string }[] = []
  on('http.fetch', (_, e) => {
    requests.push({
      url: e.url,
      headers: e.init?.headers,
      body: typeof e.init?.body === 'string' ? e.init.body : undefined,
    })
    return {
      value: {
        status: 200,
        ok: true,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({
          choices: [
            {
              message: {
                content: '<think>reasoning</think>\n自定义接口译文：先读取配置。',
              },
            },
          ],
        }),
      },
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.append({
    door: 'response',
    origin: { kind: 'model', model: 'claude-opus-4-6' },
    uuid: 'u_openai_1',
    message: {
      type: 'assistant',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'Read config file first.' }],
    },
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // 打开面板内 API 配置并输入 URL / Key / 模型
  await ui.press({ key: 'toggle-api-settings' })
  await ui.select({ key: 'cfg-api-mode', value: 'openai' })
  await ui.input({
    key: 'cfg-base-url',
    text: 'https://api.example.test/v1/',
    kind: 'change',
  })
  await ui.input({
    key: 'cfg-api-key',
    text: fakeKey,
    kind: 'change',
  })
  await ui.input({
    key: 'cfg-model',
    text: 'deepseek-chat',
    kind: 'change',
  })

  // 先保存配置，确认明文 Key 不出现在渲染树中，仅显示脱敏掩码
  await ui.press({ key: 'cfg-save' })
  expect(
    await ui.find({ text: new RegExp(fakeKey) }),
  ).toBeUndefined()
  expect(
    (await ui.find({ type: 'Text', text: /tes…654/ }))?.text,
  ).toBeTruthy()
  // 确认明文 Key 未写入 $.store 明文 JSON
  const storedRaw = JSON.stringify(capturedStore)
  expect(storedRaw).not.toContain(fakeKey)
  expect(storedRaw).toContain('deepseek-chat')

  // 点击测试连接
  await ui.press({ key: 'cfg-test' })
  expect(
    (await ui.find({ type: 'Text', text: /连接成功/ }))?.text,
  ).toBeTruthy()
  expect(requests[0]?.url).toBe('https://api.example.test/v1/chat/completions')
  expect(requests[0]?.headers?.Authorization).toBe(`Bearer ${fakeKey}`)
  expect(JSON.parse(requests[0]?.body ?? '{}').model).toBe('deepseek-chat')

  // 点击翻译思考卡片，验证走自定义 OpenAI 兼容端点并剥离 <think> 标签
  await ui.press({ key: 'tr-append:main:u_openai_1:0' })
  expect(
    (await ui.find({ type: 'Text', text: /自定义接口译文：先读取配置。/ }))
      ?.text,
  ).toBeTruthy()

  // 清除 Key 与恢复默认模式
  await ui.press({ key: 'cfg-clear-key' })
  expect((await ui.find({ type: 'Text', text: /Key: 未设置/ }))?.text).toBeTruthy()
  await ui.press({ key: 'cfg-reset' })
  expect((await ui.find({ type: 'Text', text: /已恢复默认配置/ }))?.text).toBeTruthy()
  await ui.unmount()
})

test('安全边界：禁止公网 http、CRLF 注入、跨源复用旧 Key、C1 控制字符及 HTTP 200 错误包', async ($, on) => {
  setupBase(on)
  on('clock.now', () => ({ value: 3800 }))

  let capturedBody = ''
  let capturedUrl = ''
  let capturedHeaders: Record<string, string> = {}
  on('http.fetch', (_, e) => {
    capturedUrl = e.url
    capturedHeaders = e.init?.headers ?? {}
    capturedBody = typeof e.init?.body === 'string' ? e.init.body : ''
    if (e.url.includes('err200')) {
      return {
        value: {
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          text: JSON.stringify({ error: { message: 'quota exceeded' } }),
        },
      }
    }
    return {
      value: {
        status: 200,
        ok: true,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({
          choices: [{ message: { content: 'ok\u009b31m' } }],
        }),
      },
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.append({
    door: 'response',
    origin: { kind: 'model', model: 'claude-opus-4-6' },
    uuid: 'u_sec_1',
    message: {
      type: 'assistant',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'C1\u009b control char test.' }],
    },
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 含 C1 控制字符的思考文本不应导致渲染树被引擎拒绝
  expect(
    (await ui.find({ type: 'Text', text: /C1/ }))?.text,
  ).toBeTruthy()

  await ui.press({ key: 'toggle-api-settings' })
  await ui.select({ key: 'cfg-api-mode', value: 'openai' })

  // 1) 公网 http:// 被拒绝
  await ui.input({
    key: 'cfg-base-url',
    text: 'http://api.openai.com/v1',
    kind: 'submit',
  })
  expect(
    (await ui.find({ type: 'Text', text: /公网 API 地址必须使用 https/ }))?.text,
  ).toBeTruthy()

  // 2) 查询参数内嵌凭据被拒绝
  await ui.input({
    key: 'cfg-base-url',
    text: 'https://api.example.test/v1?api_key=secret123',
    kind: 'submit',
  })
  expect(
    (await ui.find({ type: 'Text', text: /查询参数禁止包含凭据字段/ }))?.text,
  ).toBeTruthy()

  // 3) 带 CRLF 的 API Key 被拒绝
  await ui.input({
    key: 'cfg-base-url',
    text: 'https://api.example.test/v1',
    kind: 'submit',
  })
  await ui.input({
    key: 'cfg-api-key',
    text: 'sk-bad\r\nX-Injected: 1',
    kind: 'change',
  })
  await ui.input({
    key: 'cfg-model',
    text: 'gpt-4o-mini',
    kind: 'submit',
  })
  expect(
    (await ui.find({ type: 'Text', text: /只能包含可见 ASCII 字符/ }))?.text,
  ).toBeTruthy()

  // 清空非法 Key 草稿后再换到另一域名
  await ui.input({ key: 'cfg-api-key', text: '', kind: 'change' })

  // 4) 换到另一域名且留空 Key，旧域名 Key 被自动清空，不再外发
  await ui.input({
    key: 'cfg-base-url',
    text: 'https://other.example.test/v1',
    kind: 'submit',
  })
  expect((await ui.find({ type: 'Text', text: /Key: 未设置/ }))?.text).toBeTruthy()
  await ui.press({ key: 'cfg-test' })
  expect(capturedUrl).toBe('https://other.example.test/v1/chat/completions')
  expect(capturedHeaders.Authorization).toBeUndefined()

  // 5) 推理模型 o3-mini 使用 max_completion_tokens
  await ui.input({
    key: 'cfg-model',
    text: 'o3-mini',
    kind: 'submit',
  })
  await ui.press({ key: 'cfg-test' })
  const bodyObj = JSON.parse(capturedBody)
  expect(bodyObj.max_completion_tokens).toBe(512)
  expect(bodyObj.max_tokens).toBeUndefined()

  // 6) HTTP 200 带 error 字段的响应包被正确识别为接口报错
  await ui.input({
    key: 'cfg-base-url',
    text: 'http://127.0.0.1:11434/v1/err200',
    kind: 'submit',
  })
  await ui.press({ key: 'cfg-test' })
  expect(
    (await ui.find({ type: 'Text', text: /接口报错: quota exceeded/ }))?.text,
  ).toBeTruthy()

  await ui.unmount()
})

test(
  '支持通过 userConfig（密钥链）配置 Anthropic 兼容 API，并校验非法地址与脱敏报错',
  {
    options: {
      apiMode: 'anthropic',
      apiBaseUrl: 'https://proxy.example.test/gw/claude',
      apiKey: 'demo-anth-secret-123456',
      apiModel: 'claude-haiku-4-5',
    },
  },
  async ($, on) => {
    setupBase(on)
    let now = 4000
    on('clock.now', () => ({ value: (now += 150) }))

    let callCount = 0
    const seen: { url: string; headers?: Record<string, string> }[] = []
    on('http.fetch', (_, e) => {
      callCount += 1
      seen.push({ url: e.url, headers: e.init?.headers })
      if (callCount === 1) {
        // 模拟上游错误中包含 Key，确保输出给用户前被脱敏
        return {
          value: {
            status: 401,
            ok: false,
            headers: { 'content-type': 'application/json' },
            text: JSON.stringify({
              error: {
                message: 'Invalid key demo-anth-secret-123456 rejected',
              },
            }),
          },
        }
      }
      return {
        value: {
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          text: JSON.stringify({
            content: [{ type: 'text', text: 'Anthropic 兼容接口译文' }],
          }),
        },
      }
    })

    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.session.append({
      door: 'response',
      origin: { kind: 'model', model: 'claude-opus-4-6' },
      uuid: 'u_anth_1',
      message: {
        type: 'assistant',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Inspect Anthropic endpoint.' }],
      },
    })

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

    // 首次调用返回 401，校验错误脱敏且 URL 规范化为 /v1/messages + x-api-key
    await ui.press({ key: 'tr-append:main:u_anth_1:0' })
    expect(seen[0]?.url).toBe('https://proxy.example.test/gw/claude/v1/messages')
    expect(seen[0]?.headers?.['x-api-key']).toBe('demo-anth-secret-123456')
    expect(seen[0]?.headers?.['anthropic-version']).toBe('2023-06-01')
    expect(
      await ui.find({ text: /demo-anth-secret-123456/ }),
    ).toBeUndefined()
    expect(
      (await ui.find({ type: 'Text', text: /\[REDACTED\]/ }))?.text,
    ).toBeTruthy()

    // 重试成功
    await ui.press({ key: 'tr-append:main:u_anth_1:0' })
    expect(
      (await ui.find({ type: 'Text', text: /Anthropic 兼容接口译文/ }))?.text,
    ).toBeTruthy()

    // 打开设置确认密钥链来源标注，并校验非法协议 URL 被拒绝保存
    await ui.press({ key: 'toggle-api-settings' })
    expect((await ui.find({ type: 'Text', text: /密钥链/ }))?.text).toBeTruthy()
    await ui.input({
      key: 'cfg-base-url',
      text: 'file:///etc/passwd',
      kind: 'submit',
    })
    expect(
      (await ui.find({ type: 'Text', text: /仅支持 http:\/\/ 或 https:\/\// }))
        ?.text,
    ).toBeTruthy()

    await ui.unmount()
  },
)

test('自动翻译开启时为子智能体思考自动翻译，且 haiku 报错可回退会话模型', async ($, on) => {
  setupBase(on)
  let now = 5000
  on('clock.now', () => ({ value: (now += 300) }))
  const calledModels: string[] = []
  on('model.complete', (_, e) => {
    calledModels.push(e.model)
    if (e.model === 'haiku') {
      return {
        value: {
          isAnswered: false as const,
          reason: 'api-error' as const,
          status: 400,
          error: 'invalid_request' as const,
          usage: EMPTY_USAGE,
        },
      }
    }
    return {
      value: {
        isAnswered: true as const,
        text: '子智能体正在分析路由模块。',
        usage: EMPTY_USAGE,
        model: e.model,
      },
    }
  })
  on('turn.step', async function* (_, e) {
    yield {
      kind: 'thinking',
      index: 0,
      text: 'Subagent is analyzing the router module.',
    }
    yield { kind: 'text', index: 1, text: 'done' }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'done',
      toolUses: [],
      stopReason: 'end_turn',
      usage: null,
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'toggle-auto-translate' })
  await ui.unmount()

  const step = $.turn.step({
    turnId: 't_auto',
    index: 0,
    model: 'claude-opus-4-6',
    messageCount: 1,
    agentId: 'sub_auto_1',
  })
  for await (const _ of step) {
    // consume stream
  }
  await step.result

  const ui2 = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(calledModels).toEqual(['haiku', 'fallback-session-model'])
  expect(
    (await ui2.find({ type: 'Text', text: /子智能体正在分析路由模块/ }))?.text,
  ).toBeTruthy()
  await ui2.unmount()

  const widgetUi = await $.ui.mount({
    ...PANE,
    surface: 'desktop',
    props: { ...PANE.props, placement: 'widget' },
  })
  expect(
    (await widgetUi.find({ type: 'Text', text: /子智能体正在分析路由模块/ }))
      ?.text,
  ).toBeTruthy()
  await widgetUi.unmount()
})

test('批量全译与翻译失败后点击重试恢复', async ($, on) => {
  setupBase(on)
  let now = 6000
  on('clock.now', () => ({ value: (now += 300) }))
  let attempt = 0
  on('model.complete', (_, e) => {
    attempt += 1
    if (attempt === 1) {
      return {
        value: {
          isAnswered: false as const,
          reason: 'empty-reply' as const,
          usage: EMPTY_USAGE,
        },
      }
    }
    return {
      value: {
        isAnswered: true as const,
        text: '重试后翻译成功。',
        usage: EMPTY_USAGE,
        model: e.model,
      },
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.append({
    door: 'response',
    origin: { kind: 'model', model: 'claude-opus-4-6' },
    uuid: 'u_batch_1',
    message: {
      type: 'assistant',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'Need to retry this step.' }],
    },
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'translate-visible' })
  expect(
    (await ui.find({ type: 'Text', text: /翻译失败：模型返回空内容/ }))?.text,
  ).toBeTruthy()

  await ui.press({ key: 'tr-append:main:u_batch_1:0' })
  expect(
    (await ui.find({ type: 'Text', text: /重试后翻译成功/ }))?.text,
  ).toBeTruthy()
  await ui.unmount()
})

test('启动时从 $.store 恢复跨会话保存的翻译语言与显示偏好', async ($, on) => {
  mock.store(on, {
    'thinking-xray:lang-prefs': {
      srcLang: 'ja',
      dstLang: 'en',
      autoTranslate: true,
      transMode: 'translated',
    },
  })
  on('command.register', () => ({ value: { command: 'thinking' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: [] }))
  on('agent.list', () => ({ value: [] }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'toggle-auto-translate' }))?.text).toBe(
    '自动译:开',
  )
  expect((await ui.find({ key: 'cycle-trans-mode' }))?.text).toBe('显示:仅译')
  await ui.unmount()
})

test('旧版本状态格式被 shape 安全拒绝而不崩溃', async ($, on) => {
  on('state.get', () => ({
    value: { value: [{ broken: true }], version: 1 },
  }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(
    (await ui.find({ type: 'Text', text: /暂无捕获记录/ }))?.text,
  ).toBeTruthy()
  await ui.unmount()
})
