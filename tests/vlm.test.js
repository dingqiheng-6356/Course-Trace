import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LocalVlmSettings, normalizeLocalVlmBaseUrl, testLocalVlm, isLoopbackUrl } from '../lib/vlm.js'
import { TraceStore } from '../lib/db.js'
import { resolveConfig } from '../lib/config.js'
import { createFrameCapture } from '../lib/vision.js'
import { buildEvidence, coverageReport, validateNote, evidenceLabel, excerptForPrompt } from '../lib/evidence.js'
import { LlmAnalyzer } from '../lib/analyzer.js'
import { ClaimVerifier } from '../lib/verifier.js'
import { buildVideoView, renderDocx, findPython } from '../lib/document.js'
import { vlmEvidenceLabel } from '../public/coverage-view.js'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { FakeBili, makeService, tempRoot, removeTemp, readDocxText, root, scriptPath } from './helpers.js'

const python = findPython()

function runPython(code, envExtra = {}) {
  const r = spawnSync(python, ['-c', code], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...envExtra },
  })
  if (r.status !== 0) throw new Error(`python exited ${r.status}: ${r.stderr || r.stdout}`)
  return JSON.parse(r.stdout.trim())
}

function runProcess(command, args, { env = process.env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } reject(new Error('process timeout')) }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
  })
}

function bundledFfmpeg() {
  for (const base of [join(root, '.runtime', 'vision'), join(root, '.runtime', 'asr')]) {
    const exe = join(base, 'imageio_ffmpeg', 'binaries')
    if (!existsSync(exe)) continue
    const r = spawnSync(python, ['-c', `import sys; sys.path.insert(0, r"${base}"); import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())`], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0 && r.stdout.trim() && existsSync(r.stdout.trim())) return r.stdout.trim()
  }
  return null
}

async function startFakeVlm(handler) {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { body = {} }
    const item = { method: req.method, url: req.url, headers: req.headers, body }
    requests.push(item)
    try { await handler({ req, res, body, item, requests }) } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(error))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function sendVlm(res, content, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }))
}

function claimsFromPrompt(prompt) {
  const marker = '待核验 claims：\n'
  const start = prompt.indexOf(marker) + marker.length
  const end = prompt.indexOf('\n\n只返回', start)
  return JSON.parse(prompt.slice(start, end))
}

function failedFromPrompt(prompt) {
  const marker = '失败 claims：\n'
  const start = prompt.indexOf(marker) + marker.length
  const end = prompt.indexOf('\n\n只返回', start)
  return JSON.parse(prompt.slice(start, end))
}

const VLM_FRAME = {
  timeMs: 20000, toMs: 40000, engine: 'local-vlm', model: 'local-vl',
  summary: '坐标系中有两条曲线', structureType: 'chart',
  elements: [
    { name: 'x 轴', detail: '水平轴', relation: '与 y 轴垂直', confidence: 'high' },
    { name: '曲线 A', detail: '随 x 增大上升', relation: '位于曲线 B 上方', confidence: 'medium' },
  ],
  formulaLatex: 'y = kx + b', code: null, uncertain: ['纵轴刻度略模糊'], confidence: 'medium', ocrConflict: false,
}

function snapshotWithVlm() {
  return {
    desc: '本课讲解 React Hooks 与图表阅读。',
    subtitles: [
      { fromMs: 0, toMs: 5000, text: 'Hook 让函数组件可以复用状态逻辑。' },
      { fromMs: 60000, toMs: 65000, text: '依赖数组决定 effect 何时重新执行。' },
    ],
    frames: [{ timeMs: 20000, toMs: 40000, text: 'y = kx + b 图表示意', engine: 'windows-ocr' }],
    danmaku: [{ text: '这里讲得清楚', timeMs: 3000 }],
    comments: [{ text: '适合新手吗', likes: 2 }],
    availability: { danmaku: true, comments: true },
    vision: {
      status: 'ok', engine: 'windows-ocr', frames: [{ timeMs: 20000, toMs: 40000, text: 'y = kx + b 图表示意', engine: 'windows-ocr' }],
      vlm: { status: 'ok', engine: 'local-vlm', model: 'local-vl', frames: [VLM_FRAME], reason: '', warning: '', stats: { selectedFrames: 1, succeeded: 1, failed: 0 } },
    },
  }
}

test('本地 VLM 设置只允许回环地址、持久化并拒绝非本地请求', async (t) => {
  const base = tempRoot('vlm-settings')
  t.after(() => removeTemp(base))
  const store = new TraceStore(join(base, 'db.sqlite'))
  t.after(() => store.close())
  const settings = new LocalVlmSettings(store)
  const initial = settings.publicView()
  assert.equal(initial.enabled, false)
  assert.equal(initial.baseUrl, 'http://127.0.0.1:11434/v1')
  assert.equal(initial.timeoutMs, 60000)
  assert.equal(initial.maxFrames, 6)
  assert.equal(initial.local, true)
  assert.equal(initial.configured, false)
  assert.equal(settings.captureConfig().status, 'disabled')
  assert.equal(isLoopbackUrl('http://127.0.0.1:11434/v1'), true)
  assert.equal(isLoopbackUrl('http://localhost:1234/v1'), true)
  assert.equal(isLoopbackUrl('http://[::1]:11434/v1'), true)
  assert.equal(isLoopbackUrl('http://192.168.1.5:11434/v1'), false)
  assert.equal(isLoopbackUrl('https://api.deepseek.com/v1'), false)
  assert.throws(() => normalizeLocalVlmBaseUrl('https://api.openai.com/v1'), /回环地址/)
  assert.throws(() => normalizeLocalVlmBaseUrl('http://192.168.1.5:11434/v1'), /回环地址/)
  assert.throws(() => normalizeLocalVlmBaseUrl('ftp://127.0.0.1/v1'), /http 或 https/)
  assert.throws(() => settings.save({ baseUrl: 'https://api.openai.com/v1' }), /回环地址/)
  assert.throws(() => settings.save({ baseUrl: 'http://192.168.1.5:11434/v1' }), /回环地址/)
  assert.throws(() => settings.save({ timeoutMs: 500 }), /1000 到 300000/)
  assert.throws(() => settings.save({ maxFrames: 20 }), /1 到 12/)
  assert.throws(() => settings.save({ unknown: 1 }), /未知本地 VLM 设置项/)
  const saved = settings.save({ enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'llava:7b', timeoutMs: 45000, maxFrames: 8 })
  assert.equal(saved.enabled, true)
  assert.equal(saved.configured, true)
  assert.equal(saved.local, true)
  const reloaded = new LocalVlmSettings(store).publicView()
  assert.equal(reloaded.enabled, true)
  assert.equal(reloaded.model, 'llava:7b')
  assert.equal(reloaded.timeoutMs, 45000)
  assert.equal(reloaded.maxFrames, 8)
  assert.equal(settings.captureConfig().status, 'configured')
  settings.save({ model: '' })
  assert.equal(settings.captureConfig().status, 'unconfigured')
  assert.match(settings.captureConfig().reason, /模型名/)

  let called = 0
  const fetchSpy = async () => { called += 1; return new Response('{}') }
  await assert.rejects(() => testLocalVlm({ baseUrl: 'https://api.example.com/v1', model: 'x', fetchImpl: fetchSpy }), /回环地址/)
  assert.equal(called, 0, '非回环地址必须在发起任何请求前被拒绝')
  const fake = await startFakeVlm(({ res, body }) => {
    assert.equal(body.model, 'local-test-model')
    sendVlm(res, 'OK')
  })
  t.after(() => fake.close())
  const tested = await testLocalVlm({ baseUrl: fake.url, model: 'local-test-model', timeoutMs: 3000 })
  assert.equal(tested.ok, true)
  assert.equal(fake.requests.length, 1)
  assert.equal(fake.requests[0].url, '/v1/chat/completions')
  assert.equal(typeof fake.requests[0].body.messages[0].content, 'string', '连接测试只发送文本，不发送视频帧')
})

test('VLM 关键帧选样去重、时间上限、JSON 解析与 OCR 冲突降级', () => {
  const code = `
import json, tempfile, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(root, 'scripts'))})
import capture_frames as cf
base = Path(tempfile.mkdtemp(prefix='ct-vlm-select-'))
files = []
def mk(name, data):
    p = base / name
    p.write_bytes(data)
    return p
p0 = mk('frame_000_0s.png', b'A')
p1 = mk('frame_001_5s.png', b'B')
p2 = mk('frame_002_6s.png', b'B')
p3 = mk('frame_003_10s.png', b'C')
p4 = mk('frame_004_15s.png', b'D')
p5 = mk('frame_005_20s.png', b'E')
extracted = [(p0, 0.0), (p1, 5.0), (p2, 6.0), (p3, 10.0), (p4, 15.0), (p5, 20.0)]
ocr = {
    'frame_000_0s.png': '普通幻灯片文字',
    'frame_001_5s.png': '公式 y = ax + b，步骤 1',
    'frame_002_6s.png': '公式 y = ax + b，步骤 1',
    'frame_003_10s.png': '公式 y = ax + b，步骤 1',
    'frame_004_15s.png': 'def f(x):\\n    return x * x',
    'frame_005_20s.png': '',
}
candidates = [{'timeSec': 0.0, 'score': 0.1}, {'timeSec': 5.0, 'score': 0.8}, {'timeSec': 15.0, 'score': 0.7}]
sel2 = cf.select_vlm_frames(extracted, ocr, candidates, 2)
sel10 = cf.select_vlm_frames(extracted, ocr, candidates, 10)
parsed = cf.parse_vlm_content('\`\`\`json\\n' + json.dumps({'summary':' 图表 ','structureType':'chart','elements':[{'name':'x轴','detail':'水平','relation':'','confidence':'high'}],'formulaLatex':'y=x','code':None,'uncertain':['模糊'],'confidence':'medium'}) + '\\n\`\`\`')
bad = ''
empty = ''
try:
    cf.parse_vlm_content('不是 JSON')
except cf.VlmCallError as exc:
    bad = exc.code
try:
    cf.parse_vlm_content('{}')
except cf.VlmCallError as exc:
    empty = exc.code
v = {'formulaLatex': 'a^2 + b^2 = c^2', 'code': None, 'uncertain': [], 'confidence': 'high'}
marked_same = cf.mark_ocr_conflict(dict(v), 'a^2 + b^2 = c^2')
marked_diff = cf.mark_ocr_conflict(dict(v), 'z = x + y')
prep = cf.prepare_vlm_config({'enabled': True, 'baseUrl': 'https://api.example.com/v1', 'model': 'm'})
prep_missing = cf.prepare_vlm_config({'enabled': True, 'baseUrl': 'http://127.0.0.1:11434/v1', 'model': ''})
print(json.dumps({
    'times2': [x['timeSec'] for x in sel2],
    'names2': [x['path'].name for x in sel2],
    'names10': [x['path'].name for x in sel10],
    'times10': [x['timeSec'] for x in sel10],
    'parsed': parsed,
    'bad': bad,
    'empty': empty,
    'sameConflict': marked_same['ocrConflict'],
    'diffConflict': marked_diff['ocrConflict'],
    'diffConfidence': marked_diff['confidence'],
    'diffUncertain': marked_diff['uncertain'],
    'prepActive': prep['active'],
    'prepStatus': prep['status'],
    'prepReason': prep['reason'],
    'prepMissingStatus': prep_missing['status'],
}, ensure_ascii=False))
`
  const data = runPython(code)
  assert.deepEqual(data.times2, [5.0, 15.0], '应按信息量选出公式与代码帧并限制数量')
  assert.equal(data.names2.length, 2)
  assert.ok(!data.names2.includes('frame_002_6s.png'), '相同图片哈希不重复解读')
  assert.ok(!data.names2.includes('frame_003_10s.png'), '连续相同 OCR 画面的重复帧不再送入 VLM')
  assert.equal(data.times10.length, 4)
  assert.deepEqual(data.times10, [0.0, 5.0, 15.0, 20.0])
  assert.ok(data.names10.includes('frame_005_20s.png'), '没有文字但画面变化的帧仍可作为候选')
  assert.equal(data.names10.filter((x) => x === 'frame_002_6s.png').length, 0)
  assert.equal(data.parsed.summary, '图表')
  assert.equal(data.parsed.elements[0].name, 'x轴')
  assert.equal(data.bad, 'bad_json')
  assert.equal(data.empty, 'empty')
  assert.equal(data.sameConflict, false)
  assert.equal(data.diffConflict, true)
  assert.equal(data.diffConfidence, 'low')
  assert.ok(data.diffUncertain.some((x) => x.includes('以画面文字') || x.includes('为准')))
  assert.equal(data.prepActive, false)
  assert.equal(data.prepStatus, 'unavailable')
  assert.match(data.prepReason, /回环地址/)
  assert.equal(data.prepMissingStatus, 'unconfigured')
})

test('真实合成视频 + 假本地 VLM：只上传当前视频关键帧，保留 OCR 证据且不泄漏路径/base64', async (t) => {
  const base = tempRoot('vlm-e2e')
  t.after(() => removeTemp(base))
  const ffmpeg = bundledFfmpeg()
  if (!ffmpeg) return t.skip('未找到 imageio-ffmpeg 自带的 ffmpeg')
  const probe = spawnSync(python, ['-c', 'import PIL; print(PIL.__version__)'], { encoding: 'utf8' })
  if (probe.status !== 0) return t.skip('测试 Python 没有 Pillow，跳过合成视频测试')
  const gen = spawnSync(python, ['-c', `
from PIL import Image, ImageDraw, ImageFont
import subprocess, json
from pathlib import Path
base = Path(r'${base}')
font = ImageFont.truetype(r'C:\\Windows\\Fonts\\msyh.ttc', 46)
for name, lines in [('s1.png', ['线性代数 第二节 行列式', 'y = kx + b 图像']), ('s2.png', ['矩阵乘法 定义', 'def mul(A, B): return A @ B'])]:
    img = Image.new('RGB', (1280, 720), 'white')
    d = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        d.text((60, 80 + i * 100), line, font=font, fill='black')
    img.save(base / name)
video = base / 'sample.mp4'
subprocess.run([r'${ffmpeg}', '-y', '-loop', '1', '-t', '5', '-i', str(base / 's1.png'), '-loop', '1', '-t', '5', '-i', str(base / 's2.png'), '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p', '-r', '10', str(video)], check=True, capture_output=True)
`], { encoding: 'utf8', timeout: 60000, windowsHide: true })
  assert.equal(gen.status, 0, gen.stderr)
  let count = 0
  const fake = await startFakeVlm(({ res }) => {
    count += 1
    if (count === 1) {
      sendVlm(res, JSON.stringify({
        summary: '坐标系中有两条曲线', structureType: 'chart',
        elements: [{ name: 'x 轴', detail: '水平轴', relation: '与 y 轴垂直', confidence: 'high' }],
        formulaLatex: 'y = kx + b', code: null, uncertain: ['纵轴刻度略模糊'], confidence: 'medium',
      }))
    } else {
      sendVlm(res, '```json\n' + JSON.stringify({
        summary: '一段矩阵乘法代码', structureType: 'code', elements: [], formulaLatex: '',
        code: { language: 'python', content: 'def mul(A, B):\n    return A @ B' }, uncertain: [], confidence: 'high',
      }) + '\n```')
    }
  })
  t.after(() => fake.close())
  const snapPath = join(base, 'snap.json')
  writeFileSync(snapPath, JSON.stringify({
    bvid: 'BVTEST', cid: '9101', page: 1, durationSec: 10, title: 'test',
    vlm: { enabled: true, baseUrl: fake.url, model: 'fake-local-vl', timeoutMs: 15000, maxFrames: 2 },
  }), 'utf8')
  const out = join(base, 'out.json')
  const r = await runProcess(python, [join(root, 'scripts', 'capture_frames.py'), snapPath, out, '--video', join(base, 'sample.mp4'), '--max-frames', '6'], {
    timeoutMs: 120000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', COURSETRACE_RUNTIME_DIRS: [join(root, '.runtime', 'vision'), join(root, '.runtime', 'asr')].join(';') },
  })
  assert.equal(r.status, 0, r.stderr)
  const result = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(result.ok, true)
  assert.equal(result.vlm.status, 'ok')
  assert.equal(result.vlm.engine, 'local-vlm')
  assert.equal(result.vlm.model, 'fake-local-vl')
  assert.equal(result.vlm.frames.length, 2)
  assert.equal(result.vlm.frames[0].timeMs, 0)
  assert.ok(result.vlm.frames[1].timeMs >= 4000 && result.vlm.frames[1].timeMs <= 6500, `第二帧时间应对齐：${result.vlm.frames[1].timeMs}`)
  assert.equal(result.vlm.frames[0].summary, '坐标系中有两条曲线')
  assert.equal(result.vlm.frames[0].structureType, 'chart')
  assert.equal(result.vlm.frames[0].formulaLatex, 'y = kx + b')
  assert.equal(result.vlm.frames[1].code.language, 'python')
  assert.match(result.vlm.frames[1].code.content, /return A @ B/)
  assert.equal(fake.requests.length, 2)
  for (const req of fake.requests) {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.body.model, 'fake-local-vl')
    const content = req.body.messages[1].content
    const imagePart = content.find((part) => part.type === 'image_url')
    assert.ok(imagePart)
    assert.match(imagePart.image_url.url, /^data:image\/png;base64,/)
  }
  const serialized = readFileSync(out, 'utf8')
  assert.ok(!serialized.includes('base64,'), '输出证据不能包含原始 base64 数据')
  assert.ok(!serialized.includes('coursetrace-vision-'), '输出证据不能包含临时目录路径')
  assert.ok(!serialized.includes('.png'), '输出证据不能包含临时图片路径')
  // OCR 的 F 证据仍由原流程生成且不被 VLM 覆盖
  if (result.engine !== 'none') {
    assert.equal(result.frames.length, 2)
    assert.equal(result.frames[0].timeMs, 0)
    assert.ok(result.frames[1].timeMs >= 4000 && result.frames[1].timeMs <= 6500)
    assert.match(result.frames[0].text, /线性代数|行列式/)
    assert.match(result.frames[1].text, /矩阵乘法|矩阵/)
  }
})


test('本地 VLM 失败、超时、坏 JSON、空输出、断连与非本地地址都能降级且不抛错', () => {
  const code = `
import json, sys, time, threading, tempfile, os
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, ${JSON.stringify(join(root, 'scripts'))})
import capture_frames as cf
state = {'mode': 'bad_json', 'hits': 0}
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        state['hits'] += 1
        length = int(self.headers.get('Content-Length') or 0)
        self.rfile.read(length)
        mode = state['mode']
        if mode == 'http500':
            self.send_response(500); self.end_headers(); self.wfile.write(b'server error'); return
        if mode == 'slow':
            time.sleep(1.4)
        content = 'not json' if mode == 'bad_json' else ('' if mode == 'empty' else '{"summary":"ok","structureType":"slide","elements":[],"formulaLatex":"","code":null,"uncertain":[],"confidence":"high"}')
        payload = json.dumps({'choices': [{'message': {'content': content}}]}).encode('utf-8')
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.end_headers(); self.wfile.write(payload)
server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
port = server.server_address[1]
thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
base = Path(tempfile.mkdtemp(prefix='ct-vlm-fail-'))
img = base / 'frame.png'; img.write_bytes(b'fake_png_bytes')
vlm_info = cf.prepare_vlm_config({'enabled': True, 'baseUrl': f'http://127.0.0.1:{port}/v1', 'model': 'fake', 'timeoutMs': 1000, 'maxFrames': 2})
def call():
    return cf.call_local_vlm(vlm_info, img, '', 1000)
def code_of(mode):
    state['mode'] = mode
    try:
        call()
        return 'no_error'
    except cf.VlmCallError as exc:
        return exc.code
out = {}
state['mode'] = 'bad_json'
out['bad_json'] = code_of('bad_json')
state['mode'] = 'empty'
out['empty'] = code_of('empty')
state['mode'] = 'http500'
out['http500'] = code_of('http500')
state['mode'] = 'slow'
t0 = time.monotonic()
out['timeout'] = code_of('slow')
out['timeoutElapsed'] = round(time.monotonic() - t0, 2)
selected = [{'path': img, 'timeSec': 0.0, 'ocrText': ''}, {'path': img, 'timeSec': 5.0, 'ocrText': ''}]
state['mode'] = 'bad_json'
res_bad = cf.process_vlm_frames(vlm_info, selected, 10000)
out['processBad'] = {'status': res_bad['status'], 'frames': len(res_bad['frames']), 'failed': res_bad['stats']['failed'], 'reason': res_bad['reason']}
state['mode'] = 'empty'
res_empty = cf.process_vlm_frames(vlm_info, selected[:1], 10000)
out['processEmpty'] = {'status': res_empty['status'], 'frames': len(res_empty['frames']), 'reason': res_empty['reason']}
server.shutdown(); server.server_close(); thread.join(timeout=2)
res_down = cf.process_vlm_frames(vlm_info, selected[:1], 10000)
out['processDown'] = {'status': res_down['status'], 'frames': len(res_down['frames']), 'reason': res_down['reason']}
res_none = cf.process_vlm_frames(vlm_info, [], 10000)
out['processNone'] = {'status': res_none['status'], 'reason': res_none['reason']}
nonlocal_cfg = cf.prepare_vlm_config({'enabled': True, 'baseUrl': 'https://api.example.com/v1', 'model': 'fake'})
out['nonlocal'] = {'active': nonlocal_cfg['active'], 'status': nonlocal_cfg['status'], 'reason': nonlocal_cfg['reason']}
try:
    cf.call_local_vlm(nonlocal_cfg, img, '', 1000)
    out['nonlocalCall'] = 'no_error'
except ValueError as exc:
    out['nonlocalCall'] = 'value_error'
except cf.VlmCallError as exc:
    out['nonlocalCall'] = exc.code
out['hits'] = state['hits']
print(json.dumps(out, ensure_ascii=False))
`
  const data = runPython(code)
  assert.equal(data.bad_json, 'bad_json')
  assert.equal(data.empty, 'empty')
  assert.equal(data.http500, 'http_error')
  assert.equal(data.timeout, 'timeout')
  assert.ok(data.timeoutElapsed >= 0.9 && data.timeoutElapsed < 3)
  assert.equal(data.processBad.status, 'failed')
  assert.equal(data.processBad.frames, 0)
  assert.equal(data.processBad.failed, 2)
  assert.match(data.processBad.reason, /JSON/i)
  assert.notEqual(data.processEmpty.status, 'ok')
  assert.equal(data.processEmpty.frames, 0)
  assert.equal(data.processDown.status, 'unavailable')
  assert.equal(data.processDown.frames, 0)
  assert.match(data.processDown.reason, /无法连接|超时/)
  assert.equal(data.processNone.status, 'empty')
  assert.equal(data.nonlocal.active, false)
  assert.equal(data.nonlocal.status, 'unavailable')
  assert.match(data.nonlocal.reason, /回环地址/)
  assert.equal(data.nonlocalCall, 'value_error')
  assert.equal(data.hits, 7, '仅本地测试服务收到请求；非本地配置不会发起任何请求')
})

test('V 系列证据进入证据集、覆盖、分析提示、Word 与页面；OCR 的 F 证据保持不变', async (t) => {
  const snapshot = snapshotWithVlm()
  const evidence = buildEvidence(snapshot)
  const frame = evidence.find((e) => e.kind === 'frame')
  const vlm = evidence.find((e) => e.kind === 'vlm')
  assert.equal(frame.id, 'F1')
  assert.equal(frame.text, 'y = kx + b 图表示意')
  assert.equal(frame.timeMs, 20000)
  assert.equal(vlm.id, 'V1')
  assert.equal(vlm.kind, 'vlm')
  assert.equal(vlm.timeMs, 20000)
  assert.equal(vlm.toMs, 40000)
  assert.equal(vlm.engine, 'local-vlm')
  assert.equal(vlm.model, 'local-vl')
  assert.equal(vlm.confidence, 'medium')
  assert.equal(vlm.ocrConflict, false)
  assert.equal(vlm.elements.length, 2)
  assert.equal(evidenceLabel(vlm), '画面解读 0:20')
  assert.match(vlm.text, /坐标系中有两条曲线/)
  assert.match(vlm.text, /公式 LaTeX：y = kx \+ b/)
  assert.match(vlm.text, /不确定：纵轴刻度略模糊/)
  const coverage = coverageReport(snapshot, evidence)
  assert.equal(coverage.frameAvailable, true)
  assert.equal(coverage.vlmAvailable, true)
  assert.equal(coverage.vlmStatus, 'available')
  assert.equal(coverage.vlmItems, 1)
  assert.equal(coverage.vlmModel, 'local-vl')
  assert.deepEqual(coverage.vlmRange, { fromMs: 20000, toMs: 40000 })
  assert.match(coverage.note, /AI 画面解读/)
  assert.match(excerptForPrompt(evidence, 3000), /\[V1\] 画面解读 0:20/)

  const validated = validateNote({
    summary: '本课讲解 Hook 与图表。', takeaways: ['Hook 可以复用状态逻辑'],
    sections: [{
      title: '图表结构',
      points: [{ text: '画面解读显示坐标系中有两条曲线。', evidenceIds: ['V1'] }],
      extensions: [{ title: '图表理解', body: '结合画面解读，可以看到坐标系与曲线关系。', evidenceIds: ['V1', 'T1'] }],
    }],
    pitfalls: [], audienceInsights: [{ text: '观众观点不能用画面解读与讲解冒充。', evidenceIds: ['V1', 'T1', 'D1'] }], reviewQuestions: [],
  }, evidence)
  assert.deepEqual(validated.sections[0].points[0].evidenceIds, ['V1'])
  assert.deepEqual(validated.audienceInsights[0].evidenceIds, ['D1'], '观众观点仍只能引用弹幕/评论')

  let seenPrompt = ''
  const analyzer = new LlmAnalyzer({}, resolveConfig({ dataDir: 'data', libraryDir: '课程库' }))
  analyzer.complete = async ({ prompt }) => {
    seenPrompt = prompt
    return JSON.stringify({
      summary: '视频用坐标系和 Hook 示例讲解知识。', takeaways: ['Hook 复用状态逻辑'],
      keywords: ['Hook', '坐标系'],
      sections: [{
        title: '图表与 Hook', points: [{ text: 'AI 画面解读显示坐标系中有两条曲线，Hook 让函数组件复用状态逻辑。', evidenceIds: ['V1', 'T1'] }],
        extensions: [{ title: '对照理解', body: '结合视频中 Hook 的状态复用和画面解读中的坐标系结构，可以分别从代码和图形两个角度理解。', evidenceIds: ['T1', 'V1'] }],
      }],
      pitfalls: [], audienceInsights: [], reviewQuestions: [{ question: 'Hook 做什么？', answer: '复用状态逻辑。' }],
    })
  }
  const note = await analyzer.makeNote({
    video: { title: 'Hooks 与图表' }, tags: [], evidence, snapshot,
    classification: { subjectLabel: '前端开发' }, coverage,
  })
  assert.match(seenPrompt, /2-画面解读/)
  assert.match(seenPrompt, /\[V1\] 画面解读 0:20/)
  assert.match(seenPrompt, /V=AI 画面解读/)
  assert.match(seenPrompt, /以 F 的画面文字为准/)
  assert.match(seenPrompt, /不确定/)
  assert.match(seenPrompt, /不等同于讲师原话/)
  assert.equal(note.sections[0].points[0].evidenceIds[0], 'V1')

  // 没有讲解也没有 OCR 文字时，V 解读仍可进入分析提示，但明确标注为 AI 解读而非讲师原话。
  const vOnlySnapshot = {
    desc: '本课介绍坐标系与曲线。', subtitles: [], frames: [], danmaku: [], comments: [],
    availability: { transcript: false, danmaku: true, comments: true },
    vision: { status: 'unavailable', engine: 'none', frames: [], reason: 'no_local_ocr', vlm: { status: 'ok', engine: 'local-vlm', model: 'local-vl', frames: [VLM_FRAME], reason: '', warning: '' } },
  }
  const vOnlyEvidence = buildEvidence(vOnlySnapshot)
  const vOnlyCoverage = coverageReport(vOnlySnapshot, vOnlyEvidence)
  assert.equal(vOnlyCoverage.transcriptAvailable, false)
  assert.equal(vOnlyCoverage.frameAvailable, false)
  assert.equal(vOnlyCoverage.vlmAvailable, true)
  let vOnlyPrompt = ''
  analyzer.complete = async ({ prompt }) => {
    vOnlyPrompt = prompt
    return JSON.stringify({
      summary: 'AI 画面解读显示坐标系中有两条曲线。', takeaways: ['画面解读显示坐标系结构'], keywords: ['坐标系'],
      sections: [{ title: '坐标系', points: [{ text: 'AI 画面解读显示画面中有坐标系和两条曲线。', evidenceIds: ['V1'] }], extensions: [{ title: '如何读图', body: '结合画面解读的坐标系信息，可以先看横纵轴再看曲线关系。', evidenceIds: ['V1'] }] }],
      pitfalls: [], audienceInsights: [], reviewQuestions: [{ question: '画面中有什么？', answer: 'AI 画面解读显示坐标系和两条曲线。' }],
    })
  }
  const vOnlyNote = await analyzer.makeNote({
    video: { title: '图表' }, tags: [], evidence: vOnlyEvidence, snapshot: vOnlySnapshot,
    classification: { subjectLabel: '数学' }, coverage: vOnlyCoverage,
  })
  assert.match(vOnlyPrompt, /本地 AI 画面解读（V 编号）/)
  assert.match(vOnlyPrompt, /不等同于讲师原话/)
  assert.match(vOnlyPrompt, /不确定/)
  assert.doesNotMatch(vOnlyPrompt, /只复述简介明确内容的“初步知识地图”/)
  assert.equal(vOnlyNote.sections[0].points[0].evidenceIds[0], 'V1')

  // Word：区分 OCR 画面内容与 AI 画面解读
  const base = tempRoot('vlm-word')
  t.after(() => removeTemp(base))
  const outPath = join(base, 'vlm.docx')
  renderDocx({
    python, scriptPath, outPath,
    data: buildVideoView({
      video: { id: 'BVVLM:1', bvid: 'BVVLM', cid: '1', page: 1, title: 'Hooks 与图表', url: '', author: '老师', durationMs: 90000, createdAt: Date.now() },
      subject: { name: '前端开发' }, note, evidence, coverage,
    }),
  })
  const text = readDocxText(outPath)
  assert.match(text, /画面内容/)
  assert.match(text, /画面解读（AI）/)
  assert.match(text, /已取得/)
  assert.match(text, /1 处/)
  assert.match(text, /00:20–00:40/)
  assert.match(text, /画面解读 0:20/)
  assert.match(text, /标注为“画面解读”的引用来自本地 VLM/)
  assert.match(text, /不等同于讲师原话或确定事实/)
  assert.match(text, /文字内容以“画面”文字为准/)
  assert.doesNotMatch(text, /转写|字幕|OCR/i)

  // 页面 helper
  assert.equal(vlmEvidenceLabel({ count: 1, status: 'available', range: { fromMs: 20000, toMs: 40000 } }), '画面解读 1 · 00:20–00:40')
  assert.equal(vlmEvidenceLabel({ count: 0, status: 'disabled' }), '画面解读 未启用')
  assert.equal(vlmEvidenceLabel({ count: 0, status: 'unconfigured' }), '画面解读 未配置')
  assert.equal(vlmEvidenceLabel({ count: 0, status: 'unavailable' }), '画面解读 不可用')
  assert.equal(vlmEvidenceLabel({ count: 0, status: 'failed' }), '画面解读 失败')
  assert.equal(vlmEvidenceLabel({ count: 0, status: 'empty' }), '画面解读 无有效输出')
  assert.equal(vlmEvidenceLabel({ count: 0, status: 'not_collected' }), null)

  // 旧数据：没有 VLM 字段时 F 证据仍按原样生成，覆盖不出现 V 缺失
  const oldSnapshot = { ...snapshot, vision: undefined }
  delete oldSnapshot.vision
  const oldEvidence = buildEvidence(oldSnapshot)
  const oldCoverage = coverageReport(oldSnapshot, oldEvidence)
  assert.equal(oldEvidence.find((e) => e.kind === 'frame').id, 'F1')
  assert.equal(oldEvidence.find((e) => e.kind === 'frame').text, 'y = kx + b 图表示意')
  assert.equal(oldEvidence.some((e) => e.kind === 'vlm'), false)
  assert.equal(oldCoverage.frameAvailable, true)
  assert.equal(oldCoverage.vlmAvailable, false)
  assert.equal(oldCoverage.vlmStatus, 'not_collected')
  assert.ok(!oldCoverage.missing.some((x) => x.includes('画面语义解读')))
})

test('Claim 核验：V 画面解读不能单独支持事实 claim，不能当逐字引文，修复需补足非 V 证据', async () => {
  const evidence = buildEvidence(snapshotWithVlm())
  const note = {
    summary: '', takeaways: [],
    sections: [{
      title: '图表与 Hook',
      points: [
        { text: '图表显示曲线 A 位于曲线 B 上方。', evidenceIds: ['V1'] },
        { text: 'AI 画面解读显示曲线是抛物线。', evidenceIds: ['V1'] },
      ],
      extensions: [],
    }],
    pitfalls: [], audienceInsights: [], reviewQuestions: [],
  }
  const prompts = []
  const analyzer = {
    async complete({ prompt }) {
      prompts.push(prompt)
      if (prompt.includes('失败 claims：')) {
        const failed = failedFromPrompt(prompt)
        return JSON.stringify({ repairs: failed.map((c) => {
          if (c.text.includes('曲线 A 位于')) return { id: c.id, action: 'rewrite', text: '讲解与画面解读共同显示图中有两条曲线，具体上下关系不确定。', evidenceIds: ['V1', 'T1'], reason: '补足讲解依据并限定不确定关系' }
          return { id: c.id, action: 'remove', reason: '仅有 AI 画面解读，无法作为确定事实' }
        }) })
      }
      const claims = claimsFromPrompt(prompt)
      return JSON.stringify({ results: claims.map((c) => {
        if (c.text.includes('曲线 A 位于')) return { id: c.id, status: 'supported', evidenceIds: ['V1'], quotes: [{ evidenceId: 'V1', quote: '坐标系中有两条曲线' }], reason: 'V 解读提到两条曲线' }
        if (c.text.includes('抛物线')) return { id: c.id, status: 'supported', evidenceIds: ['V1'], quotes: [], reason: 'V 解读猜测' }
        if (c.kind === 'extension' && c.text.includes('最自然的讲法')) return { id: c.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: 'Hook 让函数组件可以复用状态逻辑' }], reason: 'ok' }
        if (c.text.includes('共同显示')) return { id: c.id, status: 'supported', evidenceIds: ['V1', 'T1'], quotes: [{ evidenceId: 'T1', quote: 'Hook 让函数组件可以复用状态逻辑' }], reason: '补充了讲解依据并限定不确定性' }
        return { id: c.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: 'Hook 让函数组件可以复用状态逻辑' }], reason: '讲解支持' }
      }) })
    },
  }
  const verifier = new ClaimVerifier({ analyzer })
  const { note: verified, verification } = await verifier.verifyNote({ note, evidence })
  assert.ok(prompts.some((p) => p.includes('V=本地 VLM 的 AI 画面解读')))
  assert.ok(prompts.some((p) => p.includes('仅凭 V 画面解读不能把课程事实 claim 判为 supported')))
  assert.ok(prompts.some((p) => p.includes('不能把 V 文本放入 quotes')))
  const first = verification.claims.find((c) => c.originalText.includes('曲线 A 位于'))
  assert.equal(first.initialStatus, 'unsupported', 'V 画面解读不能作为逐字引文，伪造引文应被拒绝')
  assert.equal(first.status, 'supported')
  assert.equal(first.repair, 'revised')
  assert.deepEqual(first.evidenceIds, ['V1', 'T1'])
  assert.equal(first.quotes.length, 1)
  assert.equal(first.quotes[0].evidenceId, 'T1', 'V 画面解读不能作为逐字引文')
  const second = verification.claims.find((c) => c.originalText.includes('抛物线'))
  assert.equal(second.initialStatus, 'partial', '仅凭 V 画面解读的 supported 应被降级为 partial')
  assert.equal(second.status, 'unsupported')
  assert.equal(second.removed, true)
  assert.equal(verified.sections[0].points.length, 1)
  assert.match(verified.sections[0].points[0].text, /两条曲线/)
  assert.equal(verification.status, 'revised')
})

test('服务流程：VLM 配置传给抽帧、V 证据写入笔记/覆盖/Word，V-only 可继续，VLM 失败不阻断', async (t) => {
  let seenConfig = null
  let reported = null
  const frameCapture = async (snapshot, vlmConfig) => {
    seenConfig = vlmConfig
    return {
      ok: true, status: 'ok', engine: 'windows-ocr',
      frames: [{ timeMs: 20000, toMs: 40000, text: 'y = kx + b 图表示意', engine: 'windows-ocr' }],
      vlm: { status: 'ok', engine: 'local-vlm', model: 'local-vl', frames: [VLM_FRAME], reason: '', warning: '', stats: { selectedFrames: 1, succeeded: 1, failed: 0 } },
      reason: '', stats: {},
    }
  }
  const env = await makeService({
    frameCapture,
    getVlmConfig: () => ({ enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-vl', timeoutMs: 5000, maxFrames: 2 }),
    onVlmResult: (info) => { reported = info },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' })
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  assert.equal(seenConfig.model, 'local-vl')
  assert.equal(seenConfig.baseUrl, 'http://127.0.0.1:11434/v1')
  assert.ok(reported && reported.status === 'ok' && reported.count === 1)
  const row = env.store.getNote(accepted.videoId)
  const vEvidence = row.evidence.find((e) => e.kind === 'vlm')
  assert.equal(vEvidence.id, 'V1')
  assert.equal(vEvidence.summary, '坐标系中有两条曲线')
  assert.ok(row.evidence.find((e) => e.kind === 'frame').id === 'F1', 'OCR 的 F 证据仍然保留')
  const video = env.store.getVideo(accepted.videoId)
  assert.equal(video.coverage.vlmAvailable, true)
  assert.equal(video.coverage.vlmStatus, 'available')
  assert.equal(video.coverage.vlmItems, 1)
  assert.match(video.coverage.note, /AI 画面解读/)
  const doc = env.store.getDocument(`video:${accepted.videoId}`)
  const text = readDocxText(doc.path)
  assert.match(text, /画面内容/)
  assert.match(text, /画面解读（AI）/)
  assert.match(text, /已取得/)
  assert.match(text, /1 处/)
  assert.doesNotMatch(text, /转写|字幕|OCR/i)

  // V-only：没有 OCR 文字但 VLM 解读成功，任务仍可生成笔记并保留 AI 画面解读证据。
  const bili = new FakeBili()
  bili.rows.set('BVONLY', {
    bvid: 'BVONLY', aid: 707, title: '图表阅读入门', desc: '本节通过坐标系和曲线图介绍如何阅读图表中的关系。', owner: '老师',
    pages: [{ cid: '7701', page: 1, part: '图表', durationSec: 120 }], sub: [],
  })
  const vOnlyEnv = await makeService({
    bili,
    frameCapture: async () => ({
      ok: true, status: 'unavailable', engine: 'none', frames: [], reason: 'no_local_ocr',
      vlm: { status: 'ok', engine: 'local-vlm', model: 'local-vl', frames: [VLM_FRAME], reason: '', warning: '', stats: {} },
      stats: {},
    }),
    getVlmConfig: () => ({ enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-vl', timeoutMs: 5000, maxFrames: 2 }),
  })
  t.after(() => { vOnlyEnv.service.stop(); vOnlyEnv.store.close(); removeTemp(vOnlyEnv.base) })
  const q = await vOnlyEnv.service.acceptSignal({ url: 'https://www.bilibili.com/video/BVONLY/' })
  await vOnlyEnv.service.tick()
  assert.equal(vOnlyEnv.store.getJob(q.videoId).state, 'done')
  const vOnlyVideo = vOnlyEnv.store.getVideo(q.videoId)
  assert.equal(vOnlyVideo.coverage.frameAvailable, false)
  assert.equal(vOnlyVideo.coverage.vlmAvailable, true)
  assert.equal(vOnlyVideo.coverage.vlmStatus, 'available')
  const vOnlyNote = vOnlyEnv.store.getNote(q.videoId)
  assert.ok(vOnlyNote.evidence.some((e) => e.kind === 'vlm' && e.id === 'V1'))
  const vOnlyDoc = vOnlyEnv.store.getDocument(`video:${q.videoId}`)
  const vOnlyDocText = readDocxText(vOnlyDoc.path)
  assert.match(vOnlyDocText, /画面解读（AI）/)
  assert.match(vOnlyDocText, /已取得/)
  assert.match(vOnlyDocText, /画面内容/)

  // VLM 失败：保留 OCR 证据并继续生成笔记，记录失败状态与缺失说明。
  let failedReport = null
  const failedEnv = await makeService({
    frameCapture: async () => ({
      ok: true, status: 'ok', engine: 'windows-ocr', frames: [{ timeMs: 10000, toMs: 20000, text: 'Hook 状态逻辑', engine: 'windows-ocr' }],
      vlm: { status: 'failed', engine: 'local-vlm', model: 'local-vl', frames: [], reason: '本地 VLM 调用超时', warning: '', stats: { selectedFrames: 1, failed: 1 } },
      reason: '', stats: {},
    }),
    getVlmConfig: () => ({ enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-vl', timeoutMs: 5000, maxFrames: 2 }),
    onVlmResult: (info) => { failedReport = info },
  })
  t.after(() => { failedEnv.service.stop(); failedEnv.store.close(); removeTemp(failedEnv.base) })
  const fq = await failedEnv.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' })
  await failedEnv.service.tick()
  assert.equal(failedEnv.store.getJob(fq.videoId).state, 'done')
  assert.ok(failedReport && failedReport.status === 'failed')
  const failedVideo = failedEnv.store.getVideo(fq.videoId)
  assert.equal(failedVideo.coverage.frameAvailable, true)
  assert.equal(failedVideo.coverage.vlmAvailable, false)
  assert.equal(failedVideo.coverage.vlmStatus, 'failed')
  assert.match(failedVideo.coverage.vlmReason, /超时/)
  assert.ok(failedVideo.coverage.missing.some((x) => x.includes('画面语义解读未取得有效结果')))
  assert.match(failedVideo.coverage.note, /AI 画面解读未取得有效结果/)
  const failedNote = failedEnv.store.getNote(fq.videoId)
  assert.ok(failedNote.evidence.some((e) => e.kind === 'frame'))
  assert.equal(failedNote.evidence.some((e) => e.kind === 'vlm'), false)
  const failedDoc = failedEnv.store.getDocument(`video:${fq.videoId}`)
  const failedText = readDocxText(failedDoc.path)
  assert.match(failedText, /画面解读（AI）/)
  assert.match(failedText, /调用失败/)
})

test('独立后台：本地 VLM 设置持久化、非本地拒绝、测试连接只访问本地 endpoint', async (t) => {
  const base = tempRoot('vlm-daemon')
  const free = await new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const fake = await startFakeVlm(({ res, body }) => {
    assert.equal(body.model, 'local-vl')
    sendVlm(res, 'OK')
  })
  const daemon = new CourseTraceDaemon({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), appPort: free, observationEnabled: false, transcription: 'off' })
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    try { await fake.close() } catch { /* ignore */ }
    removeTemp(base)
  })
  const { url } = await daemon.start()
  const headers = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }
  let state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.localVlm.enabled, false)
  assert.equal(state.localVlm.status, 'disabled')
  assert.equal(state.localVlm.baseUrl, 'http://127.0.0.1:11434/v1')
  assert.equal(state.localVlm.local, true)
  let res = await fetch(url + '/api/local-vlm', { method: 'PUT', headers, body: JSON.stringify({ enabled: true, baseUrl: 'https://api.openai.com/v1', model: 'x' }) })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /回环地址/)
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.localVlm.enabled, false, '非本地地址不能写入配置')
  res = await fetch(url + '/api/local-vlm', { method: 'PUT', headers, body: JSON.stringify({ enabled: true, baseUrl: fake.url, model: 'local-vl', timeoutMs: 5000, maxFrames: 3 }) })
  assert.equal(res.status, 200)
  state = await res.json()
  assert.equal(state.localVlm.enabled, true)
  assert.equal(state.localVlm.local, true)
  assert.equal(state.localVlm.configured, true)
  assert.equal(state.localVlm.status, 'configured')
  assert.equal(state.localVlm.timeoutMs, 5000)
  assert.equal(state.localVlm.maxFrames, 3)
  const persisted = JSON.parse(daemon.store.meta('localVlm'))
  assert.equal(persisted.enabled, true)
  assert.equal(persisted.model, 'local-vl')
  res = await fetch(url + '/api/local-vlm/test', { method: 'POST', headers, body: JSON.stringify({ baseUrl: fake.url, model: 'local-vl', timeoutMs: 5000 }) })
  assert.equal(res.status, 200)
  const tested = await res.json()
  assert.equal(tested.ok, true)
  assert.equal(fake.requests.length, 1)
  assert.equal(fake.requests[0].url, '/v1/chat/completions')
  assert.equal(typeof fake.requests[0].body.messages[0].content, 'string', '测试连接不发送图像')
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.localVlm.status, 'ok')
  assert.equal(state.localVlm.lastStatus, 'ok')
  res = await fetch(url + '/api/local-vlm/test', { method: 'POST', headers, body: JSON.stringify({ baseUrl: 'https://api.example.com/v1', model: 'local-vl' }) })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /回环地址/)
  assert.equal(fake.requests.length, 1, '非本地测试地址不会发出请求')
  // 关闭本地测试服务后，测试连接失败并进入不可用状态
  await fake.close()
  res = await fetch(url + '/api/local-vlm/test', { method: 'POST', headers, body: JSON.stringify({ baseUrl: fake.url, model: 'local-vl', timeoutMs: 2000 }) })
  assert.equal(res.status, 400)
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.localVlm.status, 'unavailable')
  assert.ok(state.localVlm.reason.length > 0)
})
