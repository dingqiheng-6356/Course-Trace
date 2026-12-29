import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { TraceStore } from '../lib/db.js'
import { resolveConfig } from '../lib/config.js'
import { createDeliverer, memoryTag } from '../lib/delivery.js'
import { tempRoot, removeTemp } from './helpers.js'

function makeCtx({ memory = true, failFirst = false } = {}) {
  const stats = { create: 0, followup: 0, saveFile: 0, mount: 0 }
  const events = []
  let failing = failFirst
  let live = null
  let createdOptions = null
  const agent = {
    id: null,
    session: { snapshotEvents: () => events },
    followup(message) {
      if (failing) { failing = false; throw new Error('模拟发送失败') }
      stats.followup += 1
      events.push({ type: 'user/message', data: { id: message.id, message } })
    },
  }
  const handle = { agent, dispose: async () => {} }
  const ctx = {
    get(name) {
      if (name === 'agents') return {
        create: async (options) => { stats.create += 1; createdOptions = options; agent.id = options.sessionId; live = agent; return handle },
        get: (id) => live?.id === id ? live : null,
        resume: async () => { throw new Error('本测试不应恢复') },
      }
      if (name === 'attachments') return {
        saveFile: async (input) => { stats.saveFile += 1; return { attachmentId: `sha256:file${stats.saveFile}`, name: input.name, bytes: input.data.byteLength } },
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) }
      if (name === 'agentPresets') return { resolve: async () => ({ id: 'standard' }), mount: async () => { stats.mount += 1 } }
      if (name === 'tools' && memory) return { get: (name) => name === 'memory' ? {} : undefined }
      return undefined
    },
  }
  return { ctx, stats, events, getOptions: () => createdOptions }
}

function fixture() {
  const base = tempRoot('delivery')
  const dataDir = join(base, 'data'), libraryDir = join(base, '课程库')
  const videoPath = join(libraryDir, '视频笔记', 'note.docx'), handbook = join(libraryDir, '前端开发', '学习手册.docx')
  mkdirSync(dirname(videoPath), { recursive: true })
  mkdirSync(dirname(handbook), { recursive: true })
  writeFileSync(videoPath, Buffer.from('PK fake document'))
  writeFileSync(handbook, Buffer.from('PK fake handbook'))
  const config = resolveConfig({ dataDir, libraryDir })
  const store = new TraceStore(join(dataDir, 'coursetrace.db'))
  const video = { id: 'BV1TEST:1101', bvid: 'BV1TEST', page: 1, title: 'React Hooks 实战', url: 'https://www.bilibili.com/video/BV1TEST/?p=1', durationMs: 600000 }
  const subject = { id: 'sub_front', name: '前端开发' }
  const note = { takeaways: ['理解状态逻辑', '掌握依赖数组'], reviewQuestions: [{ question: '依赖数组有什么作用？', answer: '' }], pitfalls: [] }
  const docs = { video: videoPath, handbook }
  return { base, config, store, video, subject, note, docs }
}

test('Word 文档作为原生文件块附到新建会话，重复交付不新建第二会话', async (t) => {
  const f = fixture()
  const { ctx, stats, events, getOptions } = makeCtx()
  t.after(() => { f.store.close(); removeTemp(f.base) })
  const deliver = createDeliverer({ ctx, store: f.store, config: f.config })
  const result = await deliver({ video: f.video, subject: f.subject, note: f.note, evidence: [], coverage: {}, docs: f.docs })
  assert.equal(result.status, 'delivered')
  assert.equal(result.memory.status, 'requested')
  assert.equal(stats.create, 1)
  assert.equal(stats.saveFile, 2)
  assert.equal(stats.followup, 1)
  assert.equal(typeof getOptions().setup, 'function')
  const session = events[0].data.message
  assert.equal(session.content.filter((c) => c.type === 'file').length, 2)
  assert.equal(session.content.find((c) => c.type === 'file').attachment.attachmentId, 'sha256:file1')
  assert.match(session.content[0].text, /target="project"/)
  assert.match(session.content[0].text, new RegExp(memoryTag(f.video)))
  assert.equal(getOptions().meta.cwd, dirname(f.config.dataDir))
  assert.equal(getOptions().agentOptions.model, 'test-model')
  assert.equal(f.store.getSession(f.video.id).status, 'delivered')

  const again = await deliver({ video: f.video, subject: f.subject, note: f.note, evidence: [], coverage: {}, docs: f.docs })
  assert.equal(again.status, 'delivered')
  assert.equal(stats.create, 1)
  assert.equal(stats.followup, 1)
})

test('投递过程中断后重试复用已保存的附件和会话', async (t) => {
  const f = fixture()
  const { ctx, stats, events } = makeCtx({ failFirst: true })
  t.after(() => { f.store.close(); removeTemp(f.base) })
  const deliver = createDeliverer({ ctx, store: f.store, config: f.config })
  await assert.rejects(() => deliver({ video: f.video, subject: f.subject, note: f.note, evidence: [], coverage: {}, docs: f.docs }), /模拟发送失败/)
  assert.equal(f.store.getSession(f.video.id).status, 'sending')
  await deliver({ video: f.video, subject: f.subject, note: f.note, evidence: [], coverage: {}, docs: f.docs })
  assert.equal(stats.create, 1)
  assert.equal(stats.saveFile, 2)
  assert.equal(stats.followup, 1)
  assert.equal(events.length, 1)
  assert.equal(f.store.getSession(f.video.id).status, 'delivered')
})

test('memory-evolve 不可用时文档照常交付，并记录跳过记忆', async (t) => {
  const f = fixture()
  const { ctx, events } = makeCtx({ memory: false })
  t.after(() => { f.store.close(); removeTemp(f.base) })
  const deliver = createDeliverer({ ctx, store: f.store, config: f.config })
  const result = await deliver({ video: f.video, subject: f.subject, note: f.note, evidence: [], coverage: {}, docs: f.docs })
  assert.equal(result.memory.status, 'skipped')
  assert.doesNotMatch(events[0].data.message.content[0].text, /target="project"/)
  assert.equal(events[0].data.message.content.filter((c) => c.type === 'file').length, 2)
})
