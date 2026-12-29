import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, basename } from 'node:path'
import { sha1, errorText, hms } from './util.js'

function memoryTag(video) {
  return `CT-${sha1(video.id).slice(0, 12)}`
}

function makePrompt({ video, subject, note, refs, withMemory }) {
  const tag = memoryTag(video)
  const takeaways = (note.takeaways || []).slice(0, 3).map((x, i) => `${i + 1}. ${x}`).join('\n') || '（见附件学习笔记）'
  const intro = [
    `这是 CourseTrace 为新课自动创建的学习会话。它已把《${video.title}》整理进「${subject.name}」，并附上视频知识笔记和更新后的学习手册。`,
    `视频：${video.url || video.bvid}`,
    `时长：${hms(video.durationMs) || '未知'}`,
    '附件是自动生成的成品，请不要改写、移动或重新生成文件，也不要根据未给出的资料补写内容。只有用户明确要求时才修改文档。',
    `本课已经提炼出的要点：\n${takeaways}`,
  ].join('\n')
  if (!withMemory) return intro + '\n\n请简短确认收到，并给用户一个可继续提问的起点。'
  const entry = [
    `【CourseTrace 学习记录 ${tag}】学科：${subject.name}｜视频：${video.title}｜BV ${video.bvid} P${video.page || 1}`,
    `视频知识笔记：${refs.find((r) => r.role === 'video')?.path || ''}`,
    `学科学习手册：${refs.find((r) => r.role === 'handbook')?.path || ''}`,
    `本次带走：${(note.takeaways || []).slice(0, 3).join('；')}`,
    `待复习：${note.reviewQuestions?.[0]?.question || (note.pitfalls?.[0]?.text || '回看知识要点')}`,
  ].join('\n')
  return [
    intro,
    '',
    '不要读取附件、不要运行任何命令，也不要调用除记忆工具以外的工具；直接依据上面的已知要点完成。',
    '请先用简短中文帮助用户抓住本课重点，然后使用 dsh-memory-evolve 的学习记忆工具记录本次学习。',
    '',
    '记忆步骤（只使用正式记忆工具，不要直接改写记忆文件）：',
    '1. 先查看当前项目已有的学习记忆，查找相同标记是否已存在；已有就不要再添加。',
    '2. 若不存在，用 memory 工具 action="add"、target="project"，把下面这条紧凑记录作为一条项目进展写入。不要写入 global/user/key，不要写入弹幕或评论原文。',
    '3. 记忆写入失败或工具不可用时，直接说明未记录；不要影响对附件的说明。',
    '',
    '要写入的一条记录：',
    entry,
    '',
    '最后请用 2~4 句话说明知识笔记中提到的核心主题，并给出一个用户可接着问的问题。不要再次输出整篇笔记。',
  ].join('\n')
}

function hasMemoryTool(ctx) {
  try {
    const tools = ctx.get?.('tools') || ctx.tools
    return Boolean(tools?.get?.('memory') || tools?.getAll?.().some?.((t) => t.name === 'memory'))
  } catch { return false }
}

/** 与 GUI 新建会话走同一条工作区挂接路径，否则会话虽存在却不在左侧分组。 */
export async function attachSessionToWorkspace(ctx, sessionId, cwd, log = () => {}) {
  const registry = ctx.get?.('workspaceRegistry') || ctx.workspaceRegistry
  if (!registry?.resolveByPath || !registry?.create) return { ok: false, error: 'workspaceRegistry 服务不可用' }
  let lastError = null
  for (const delayMs of [0, 250, 700]) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
    try {
      let workspace = await registry.resolveByPath(cwd)
      if (!workspace) workspace = await registry.create(cwd)
      await workspace.attachSession(sessionId)
      return { ok: true, workspaceId: workspace.id, workspaceTitle: workspace.title }
    } catch (error) {
      lastError = error
    }
  }
  log(`attach workspace failed for ${sessionId}: ${errorText(lastError)}`)
  return { ok: false, error: errorText(lastError) }
}

/**
 * 把成品附到新的 DSH 会话。会话、附件和消息使用持久化步骤记录；任何一步失败
 * 后服务重试都会复用已有结果，不重新建课。
 */
export function createDeliverer({ ctx, store, config, log = () => {} }) {
  const handles = new Map()
  const rootCwd = dirname(config.dataDir)

  async function getModelOptions() {
    if (config.provider && config.model) return { provider: config.provider, model: config.model }
    try {
      const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model }
    } catch { /* ignore */ }
    return {}
  }

  async function composeSetup() {
    let presetId = null
    let setup = undefined
    try {
      const presets = ctx.get?.('agentPresets')
      if (presets?.resolve && presets?.mount) {
        const resolved = await presets.resolve(undefined)
        presetId = String(resolved?.id || '').trim() || null
        if (presetId) setup = async (agentCtx) => { await presets.mount(agentCtx, presetId) }
      }
    } catch (error) {
      log(`preset resolution failed: ${errorText(error)}`)
    }
    return { presetId, setup }
  }

  async function ensureAgent(record, video) {
    const agents = ctx.get?.('agents') || ctx.agents
    if (!agents) throw new Error('DSH agents 服务不可用')
    const existing = record.sessionId ? agents.get?.(record.sessionId) : null
    if (existing) return existing
    if (record.sessionId) {
      const handle = handles.get(record.sessionId)
      if (handle) return handle.agent
    }
    const { presetId, setup } = await composeSetup()
    const agentOptions = await getModelOptions()
    if (record.sessionId) {
      try {
        const handle = await agents.resume({ resumeSessionId: record.sessionId, agentOptions, setup })
        handles.set(record.sessionId, handle)
        return handle.agent
      } catch (error) {
        log(`resume failed for ${record.sessionId}, will not silently create a duplicate: ${errorText(error)}`)
        throw error
      }
    }
    const sessionId = `session-${randomUUID()}`
    store.saveSession({ videoId: video.id, sessionId, status: 'creating', refs: record.refs })
    const handle = await agents.create({
      sessionId,
      agentOptions,
      meta: { cwd: rootCwd, ...(presetId ? { agentPreset: presetId } : {}) },
      ...(setup ? { setup } : {}),
    })
    handles.set(sessionId, handle)
    const attached = await attachSessionToWorkspace(ctx, sessionId, rootCwd, log)
    store.saveSession({ videoId: video.id, sessionId, status: 'session_ready', refs: record.refs, error: attached.ok ? null : `会话已创建，但工作区挂接失败：${attached.error}` })
    return handle.agent
  }

  async function ensureAttachments(video, subject, docs) {
    let record = store.getSession(video.id)
    if (record?.refs?.length) return record
    const attachments = ctx.get?.('attachments') || ctx.attachments
    if (!attachments?.saveFile) throw new Error('DSH attachments 服务不可用，不能把 Word 作为会话附件投递')
    const wanted = [
      { role: 'video', path: docs.video, label: '视频知识笔记' },
      { role: 'handbook', path: docs.handbook, label: '学习手册' },
    ]
    const refs = []
    for (const item of wanted) {
      const data = new Uint8Array(readFileSync(item.path))
      const saved = await attachments.saveFile({ data, name: basename(item.path) })
      refs.push({ role: item.role, label: item.label, path: item.path, attachmentId: String(saved.attachmentId), name: String(saved.name || basename(item.path)), bytes: Number(saved.bytes) || data.length })
    }
    record = store.getSession(video.id) || { videoId: video.id, sessionId: null, status: 'attachments_ready' }
    store.saveSession({ videoId: video.id, sessionId: record.sessionId, status: 'attachments_ready', refs })
    return store.getSession(video.id)
  }

  return async function deliver({ video, subject, note, evidence, coverage, docs }) {
    let record = store.getSession(video.id)
    if (record?.status === 'delivered' && record.refs?.length) {
      if (record.sessionId) await attachSessionToWorkspace(ctx, record.sessionId, rootCwd, log)
      return { status: 'delivered', sessionId: record.sessionId, memory: store.getMemory(video.id)?.status === 'requested' ? { status: 'requested' } : undefined }
    }
    record = await ensureAttachments(video, subject, docs)
    const withMemory = hasMemoryTool(ctx)
    const agent = await ensureAgent(record, video)
    record = store.getSession(video.id)
    const messageId = `coursetrace-${sha1(video.id).slice(0, 24)}`
    let already = false
    try {
      const events = agent.session?.snapshotEvents?.() || []
      already = events.some((e) => e?.type === 'user/message' && (e?.data?.id === messageId || e?.data?.message?.id === messageId))
    } catch { /* 无法读历史时依赖持久化的 sending 状态 */ }
    if (!already) {
      store.saveSession({ videoId: video.id, sessionId: record.sessionId, refs: record.refs, status: 'sending' })
      const content = [
        { type: 'text', text: makePrompt({ video, subject, note, refs: record.refs, withMemory }) },
        ...record.refs.map((r) => ({ type: 'file', attachment: { attachmentId: r.attachmentId, name: r.name, bytes: r.bytes } })),
      ]
      agent.followup({ id: messageId, role: 'user', content, source: { kind: 'user' } })
    }
    store.saveSession({ videoId: video.id, sessionId: record.sessionId, refs: record.refs, status: 'delivered', messageId, error: null })
    const memory = withMemory ? { status: 'requested', note: `已随新会话请求写入项目记忆 ${memoryTag(video)}` } : { status: 'skipped', note: 'dsh-memory-evolve 的 memory 工具当前不可用，文档已照常交付' }
    store.saveMemory(video.id, memory)
    log(`session delivered ${record.sessionId} for ${video.id}`)
    return { status: 'delivered', sessionId: record.sessionId, memory }
  }
}

export { memoryTag }
