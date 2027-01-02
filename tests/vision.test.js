import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, scriptPath, tempRoot, removeTemp, readDocxText, makeService } from './helpers.js'
import { findPython, buildVideoView, renderDocx } from '../lib/document.js'
import { resolveConfig } from '../lib/config.js'
import { createFrameCapture, detectVisionDeps } from '../lib/vision.js'
import { buildEvidence, coverageReport, validateNote, evidenceLabel, excerptForPrompt } from '../lib/evidence.js'
import { LlmAnalyzer } from '../lib/analyzer.js'
import { frameEvidenceLabel, cleanCoverageNote } from '../public/coverage-view.js'
import { RuntimeSettings } from '../lib/runtime-settings.js'
import { TraceStore } from '../lib/db.js'
import { CourseTraceDaemon } from '../lib/daemon.js'

const python = findPython()

function runPython(code, envExtra = {}) {
  const r = spawnSync(python, ['-c', code], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...envExtra },
  })
  if (r.status !== 0) throw new Error(`python exited ${r.status}: ${r.stderr || r.stdout}`)
  return JSON.parse(r.stdout.trim())
}

function windowsOcrCheck(tmp) {
  if (process.platform !== 'win32') return null
  const out = join(tmp, 'ocr-check.json')
  const ps = join(root, 'scripts', 'ocr_windows.ps1')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Check', '-Out', out], { encoding: 'utf8', timeout: 40000, windowsHide: true })
  if (r.status !== 0 || !existsSync(out)) return null
  try {
    const data = JSON.parse(readFileSync(out, 'utf8'))
    return data.available ? data : null
  } catch { return null }
}

function bundledFfmpeg() {
  for (const base of [join(root, '.runtime', 'vision'), join(root, '.runtime', 'asr')]) {
    const dir = join(base, 'imageio_ffmpeg', 'binaries')
    if (!existsSync(dir)) continue
    const ff = spawnSync(python, ['-c', `import sys; sys.path.insert(0, r"${base}"); import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())`], { encoding: 'utf8', windowsHide: true })
    if (ff.status === 0 && ff.stdout.trim() && existsSync(ff.stdout.trim())) return ff.stdout.trim()
  }
  return null
}

test('帧变化筛选、时间对齐与 OCR 文字合并逻辑', () => {
  const code = `
import sys, json
sys.path.insert(0, ${JSON.stringify(join(root, 'scripts'))})
import capture_frames as cf
W, H = 96, 54
def split_frame(kind):
    # kind: 0 全白；1 下半黑；2 左半白右半黑；3 左半白右半深灰
    arr = bytearray([255] * (W * H))
    for y in range(H):
        for x in range(W):
            if kind == 1 and y >= H // 2: arr[y * W + x] = 0
            elif kind == 2 and x >= W // 2: arr[y * W + x] = 0
            elif kind == 3 and x >= W // 2: arr[y * W + x] = 100
    return bytes(arr)
sel = cf.FrameSelector(change_threshold=0.03, min_gap_sec=2.0)
kept = []
for t, kind in [(0,0),(1,0),(2,1),(3,1),(4,2),(5,3),(6,3)]:
    if sel.offer(t, split_frame(kind)):
        kept.append(t)
pool = cf.select_ocr_pool([{'timeSec': i * 2.0, 'score': (1.0 if i == 0 else 0.05 + (i % 4) * 0.01)} for i in range(10)], 5)
thin = cf.thin_items(list(range(10)), 4)
norm = cf.normalize_ocr_text('线 性 代 数 第 二 节\\n行列式 等 于 主对角线  det(A) = a 1 1')
items = [
    {'timeSec': 0, 'text': '线 性 代 数 第 二 节'},
    {'timeSec': 2, 'text': '线性代数第二节'},
    {'timeSec': 4, 'text': '矩阵乘法 定义'},
    {'timeSec': 6, 'text': '矩阵乘法定义'},
    {'timeSec': 8, 'text': ''},
    {'timeSec': 10, 'text': '矩阵乘法定义'},
]
merged = cf.merge_ocr_frames(items, duration_ms=20000, engine='windows-ocr', tail_ms=10000)
print(json.dumps({
    'kept': kept,
    'poolTimes': [x['timeSec'] for x in pool],
    'thin': thin,
    'norm': norm,
    'merged': [{'timeMs': m['timeMs'], 'toMs': m['toMs'], 'text': m['text']} for m in merged],
}, ensure_ascii=False))
`
  const data = runPython(code)
  assert.deepEqual(data.kept, [0, 2, 4, 6], '静态画面和间隔不足的变化不应重复产生候选帧')
  assert.equal(data.poolTimes.length, 5)
  assert.equal(data.poolTimes[0], 0, '强变化帧应进入 OCR 池')
  assert.deepEqual([...data.poolTimes].sort((a, b) => a - b), data.poolTimes)
  assert.equal(new Set(data.poolTimes).size, 5)
  assert.deepEqual(data.thin, [0, 3, 6, 9])
  assert.match(data.norm, /线性代数第二节/)
  assert.match(data.norm, /行列式等于主对角线/)
  assert.match(data.norm, /det\(A\) = a 1 1/)
  assert.equal(data.merged.length, 3)
  assert.deepEqual(data.merged.map((m) => m.timeMs), [0, 4000, 10000])
  assert.equal(data.merged[0].toMs, 4000, '同一画面连续出现时只保留一条并延长时间范围')
  assert.equal(data.merged[1].toMs, 8000)
  assert.equal(data.merged[2].toMs, 20000)
})

test('画面采集包装器：成功、无文字、失败与依赖缺失', async (t) => {
  const base = tempRoot('vision-wrapper')
  t.after(() => removeTemp(base))
  mkdirSync(join(base, '.runtime', 'vision', 'yt_dlp'), { recursive: true })
  mkdirSync(join(base, '.runtime', 'vision', 'imageio_ffmpeg'), { recursive: true })
  mkdirSync(join(base, 'data'), { recursive: true })
  const fakeScript = join(base, 'fake-vision.py')
  writeFileSync(fakeScript, [
    'import json, sys',
    'snap = json.load(open(sys.argv[1], encoding="utf-8"))',
    'mode = snap.get("title")',
    'if mode == "ok":',
    '    res = {"ok": True, "status": "ok", "engine": "windows-ocr", "frames": [{"timeMs": 20000, "toMs": 45000, "text": "  第一页 公式  ", "engine": "windows-ocr"}, {"timeMs": 75000, "toMs": 90000, "text": "第二页 代码"}], "stats": {"frameItems": 2}}',
    'elif mode == "empty":',
    '    res = {"ok": True, "status": "no_text", "engine": "windows-ocr", "frames": [], "reason": "画面中没有识别到可用文字"}',
    'elif mode == "fail":',
    '    res = {"ok": False, "status": "failed", "engine": "none", "frames": [], "error": "download failed"}',
    'else:',
    '    res = {"ok": True, "status": "unavailable", "engine": "none", "frames": [], "reason": "no_chinese_ocr_language"}',
    'json.dump(res, open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False)',
  ].join('\n'), 'utf8')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), vision: 'auto', visionMaxFrames: 12 })
  const deps = detectVisionDeps(base)
  assert.equal(deps.available, true)
  const capture = createFrameCapture({ rootDir: base, config, python, scriptPath: fakeScript, deps })
  const ok = await capture({ bvid: 'BVX', cid: '1', page: 1, durationSec: 120, title: 'ok' })
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.frames.length, 2)
  assert.equal(ok.frames[0].text, '第一页 公式')
  assert.equal(ok.frames[1].engine, 'windows-ocr')
  const empty = await capture({ bvid: 'BVX', cid: '1', page: 1, durationSec: 120, title: 'empty' })
  assert.equal(empty.ok, true)
  assert.equal(empty.status, 'no_text')
  assert.deepEqual(empty.frames, [], '没有识别到文字时不能伪造画面证据')
  const failed = await capture({ bvid: 'BVX', cid: '1', page: 1, durationSec: 120, title: 'fail' })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /download failed/)
  assert.deepEqual(failed.frames, [])
  const unavailable = await capture({ bvid: 'BVX', cid: '1', page: 1, durationSec: 120, title: 'unavailable' })
  assert.equal(unavailable.ok, true)
  assert.equal(unavailable.status, 'unavailable')
  assert.match(unavailable.reason, /中文文字识别/)
  const off = createFrameCapture({ rootDir: base, config: resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), vision: 'off' }), python, scriptPath: fakeScript, deps })
  assert.equal(off, null, 'vision: off 时不应创建画面采集器')
  const missing = detectVisionDeps(join(base, 'empty-root'))
  assert.equal(missing.available, false)
  assert.match(missing.reason, /yt-dlp/)
  assert.equal(createFrameCapture({ rootDir: join(base, 'empty-root'), config, python, scriptPath: fakeScript, deps: missing }), null)
})

test('本地 Windows OCR：正常识别中文文字，坏图记录失败且不伪造文字', (t) => {
  const base = tempRoot('ocr-windows')
  t.after(() => removeTemp(base))
  const check = windowsOcrCheck(base)
  if (!check) return t.skip('本机没有可用的 Windows 中文 OCR')
  const probe = spawnSync(python, ['-c', 'import PIL; print(PIL.__version__)'], { encoding: 'utf8' })
  if (probe.status !== 0) return t.skip('测试 Python 没有 Pillow，跳过生成示例图片')
  const frames = join(base, 'frames')
  mkdirSync(frames, { recursive: true })
  const gen = spawnSync(python, ['-c', `
from PIL import Image, ImageDraw, ImageFont
img = Image.new('RGB', (1200, 360), 'white')
d = ImageDraw.Draw(img)
font = ImageFont.truetype(r'C:\\Windows\\Fonts\\msyh.ttc', 44)
d.text((40, 40), '线性代数 第二节 行列式', font=font, fill='black')
d.text((40, 170), '行列式等于主对角线乘积减去副对角线乘积', font=font, fill='black')
img.save(r'${join(frames, 'frame_000.png')}')
`], { encoding: 'utf8', windowsHide: true })
  assert.equal(gen.status, 0, gen.stderr)
  const ps = join(root, 'scripts', 'ocr_windows.ps1')
  const out = join(base, 'ocr-ok.json')
  let r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-InputDir', frames, '-Out', out], { encoding: 'utf8', timeout: 60000, windowsHide: true })
  assert.equal(r.status, 0, r.stderr)
  const good = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(good.ok, true)
  assert.equal(good.results[0].ok, true)
  const norm = runPython(`
import sys, json
sys.path.insert(0, ${JSON.stringify(join(root, 'scripts'))})
import capture_frames as cf
print(json.dumps({'text': cf.normalize_ocr_text(${JSON.stringify(good.results[0].text)})}, ensure_ascii=False))
`)
  assert.match(norm.text, /线性代数/)
  assert.match(norm.text, /行列式/)
  writeFileSync(join(frames, 'frame_999_broken.png'), Buffer.from('not a real png'))
  const badOut = join(base, 'ocr-bad.json')
  r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-InputDir', frames, '-Out', badOut], { encoding: 'utf8', timeout: 60000, windowsHide: true })
  assert.equal(r.status, 0, r.stderr)
  const bad = JSON.parse(readFileSync(badOut, 'utf8'))
  const broken = bad.results.find((x) => x.file === 'frame_999_broken.png')
  assert.equal(broken.ok, false)
  assert.equal(broken.text, '')
})

test('离线端到端：合成双画面视频能采样去重、对齐时间并 OCR', (t) => {
  const base = tempRoot('vision-e2e')
  t.after(() => removeTemp(base))
  const ffmpeg = bundledFfmpeg()
  if (!ffmpeg) return t.skip('未找到 imageio-ffmpeg 自带的 ffmpeg')
  if (!windowsOcrCheck(base)) return t.skip('本机没有可用的 Windows 中文 OCR')
  const probe = spawnSync(python, ['-c', 'import PIL; print(PIL.__version__)'], { encoding: 'utf8' })
  if (probe.status !== 0) return t.skip('测试 Python 没有 Pillow')
  const gen = spawnSync(python, ['-c', `
from PIL import Image, ImageDraw, ImageFont
import subprocess, json
from pathlib import Path
base = Path(r'${base}')
font = ImageFont.truetype(r'C:\\Windows\\Fonts\\msyh.ttc', 46)
for name, lines in [('s1.png', ['线性代数 第二节 行列式', 'det(A) = a11*a22 - a12*a21']), ('s2.png', ['矩阵乘法 定义', 'C = A * B'])]:
    img = Image.new('RGB', (1280, 720), 'white')
    d = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        d.text((60, 80 + i * 100), line, font=font, fill='black')
    img.save(base / name)
video = base / 'sample.mp4'
subprocess.run([r'${ffmpeg}', '-y', '-loop', '1', '-t', '5', '-i', str(base / 's1.png'), '-loop', '1', '-t', '5', '-i', str(base / 's2.png'), '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p', '-r', '10', str(video)], check=True, capture_output=True)
(base / 'snap.json').write_text(json.dumps({'bvid': 'BVTEST', 'page': 1, 'durationSec': 10, 'title': 'test'}), encoding='utf-8')
`], { encoding: 'utf8', timeout: 60000, windowsHide: true })
  assert.equal(gen.status, 0, gen.stderr)
  const out = join(base, 'out.json')
  const r = spawnSync(python, [join(root, 'scripts', 'capture_frames.py'), join(base, 'snap.json'), out, '--video', join(base, 'sample.mp4'), '--max-frames', '6'], {
    encoding: 'utf8', timeout: 120000, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', COURSETRACE_RUNTIME_DIRS: [join(root, '.runtime', 'vision'), join(root, '.runtime', 'asr')].join(';') },
  })
  assert.equal(r.status, 0, r.stderr)
  const result = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(result.ok, true)
  assert.equal(result.status, 'ok')
  assert.equal(result.engine, 'windows-ocr')
  assert.equal(result.frames.length, 2, '两页幻灯片应生成两条画面证据，重复帧应合并')
  assert.equal(result.frames[0].timeMs, 0)
  assert.match(result.frames[0].text, /线性代数|行列式/)
  assert.ok(result.frames[1].timeMs >= 4000 && result.frames[1].timeMs <= 6500, `第二页时间戳应接近 5 秒：${result.frames[1].timeMs}`)
  assert.match(result.frames[1].text, /矩阵乘法|矩阵/)
  assert.ok(result.stats.sampledFrames >= 9)
  assert.ok(result.stats.mergedFrames >= 2)
})

test('画面证据进入分析器、校验、覆盖报告与 Word 渲染', async (t) => {
  const frameCapture = async () => ({
    ok: true, status: 'ok', engine: 'windows-ocr',
    frames: [
      { timeMs: 20000, toMs: 45000, text: 'Hooks 状态复用：let [count, setCount] = useState(0)', engine: 'windows-ocr' },
      { timeMs: 75000, toMs: 95000, text: '依赖数组 [] 表示只执行一次', engine: 'windows-ocr' },
    ],
    stats: { frameItems: 2, engine: 'windows-ocr' },
  })
  const env = await makeService({ frameCapture })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1', title: 'React Hooks 实战' })
  assert.equal(accepted.status, 'queued')
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  const video = env.store.getVideo(accepted.videoId)
  assert.equal(video.coverage.frameAvailable, true)
  assert.equal(video.coverage.frameStatus, 'available')
  assert.equal(video.coverage.frameItems, 2)
  assert.equal(video.coverage.frameEngine, 'windows-ocr')
  assert.deepEqual(video.coverage.frameRange, { fromMs: 20000, toMs: 95000 })
  assert.match(video.coverage.note, /画面中的文字/)
  const snapshot = JSON.parse(readFileSync(join(env.config.dataDir, 'snapshots', `${(await import('../lib/util.js')).sha1(accepted.videoId)}.json`), 'utf8'))
  assert.equal(snapshot.vision.status, 'ok')
  assert.equal(snapshot.vision.frames.length, 2)
  const noteRow = env.store.getNote(accepted.videoId)
  const frames = noteRow.evidence.filter((e) => e.kind === 'frame')
  assert.deepEqual(frames.map((e) => e.id), ['F1', 'F2'])
  assert.equal(frames[0].timeMs, 20000)
  assert.equal(frames[0].toMs, 45000)
  assert.equal(frames[0].origin, 'windows-ocr')
  assert.equal(frames[1].timeMs, 75000)
  assert.equal(frames[1].toMs, 95000)
  assert.ok(noteRow.note.evidenceIds.includes('F1'))
  const framePoint = noteRow.note.sections[0].points.find((p) => p.evidenceIds.includes('F1'))
  assert.ok(framePoint, '笔记要点应能引用画面证据 F1')
  assert.match(framePoint.text, /画面显示/)
  assert.ok(noteRow.note.sections[0].extensions[0].evidenceIds.includes('F1'))
  const doc = env.store.getDocument(`video:${accepted.videoId}`)
  const text = readDocxText(doc.path)
  assert.match(text, /画面内容/)
  assert.match(text, /可用/)
  assert.match(text, /2 处/)
  assert.match(text, /00:20–01:35/)
  assert.match(text, /画面 0:20/)
  assert.doesNotMatch(text, /转写|字幕|OCR/i)

  // 分析器提示词要明确区分“老师讲的”和“画面写的”，并支持无讲解时只依据画面整理。
  const evidence = buildEvidence({
    desc: '本课介绍依赖数组与副作用。',
    subtitles: [{ fromMs: 60000, toMs: 65000, text: '依赖数组决定 effect 何时重新执行。' }],
    frames: [{ timeMs: 20000, toMs: 45000, text: 'useEffect(() => {...}, [count])', engine: 'windows-ocr' }],
    danmaku: [], comments: [], availability: { danmaku: true, comments: true },
  })
  assert.equal(evidenceLabel(evidence.find((e) => e.kind === 'frame')), '画面 0:20')
  assert.match(excerptForPrompt(evidence, 2000), /\[F1\] 画面 0:20/)
  const validated = validateNote({
    summary: '依赖数组控制副作用执行时机。', takeaways: ['依赖数组'],
    sections: [
      { title: '后讲的主题', points: [{ text: '讲解内容。', evidenceIds: ['T1'] }] },
      { title: '画面主题', points: [{ text: '画面展示了 useEffect 的写法。', evidenceIds: ['F1'] }] },
    ],
  }, evidence)
  assert.deepEqual(validated.sections.map((s) => s.title), ['画面主题', '后讲的主题'], '主题应按讲解与画面时间排序')
  const checkpoint = evidence.find((e) => e.id === 'T1')
  assert.ok(checkpoint)
  const noTransition = {
    desc: '本视频介绍行列式。',
    subtitles: [],
    frames: [{ timeMs: 12000, toMs: 30000, text: '二阶行列式 = a11*a22 - a12*a21', engine: 'windows-ocr' }],
    danmaku: [], comments: [], availability: { danmaku: true, comments: true },
  }
  const visionOnlyEvidence = buildEvidence(noTransition)
  const visionOnlyCoverage = coverageReport(noTransition, visionOnlyEvidence)
  assert.equal(visionOnlyCoverage.transcriptAvailable, false)
  assert.equal(visionOnlyCoverage.frameAvailable, true)
  assert.equal(visionOnlyCoverage.frameStatus, 'available')
  const analyzer = new LlmAnalyzer({}, resolveConfig({ dataDir: 'data', libraryDir: '课程库' }))
  let seenPrompt = ''
  analyzer.complete = async ({ prompt }) => {
    seenPrompt = prompt
    return JSON.stringify({
      summary: '视频给出二阶行列式的计算公式。',
      takeaways: ['二阶行列式按对角线相乘再相减'],
      keywords: ['行列式'],
      sections: [{ title: '二阶行列式', points: [{ text: '画面显示二阶行列式为 a11*a22 - a12*a21。', evidenceIds: ['F1'] }], extensions: [{ title: '用对角线记忆', body: '结合画面中的二阶行列式公式，可以按主对角线乘积减副对角线乘积来记。', evidenceIds: ['F1'] }] }],
      pitfalls: [], audienceInsights: [], reviewQuestions: [{ question: '二阶行列式怎么算？', answer: '主对角线乘积减副对角线乘积。' }],
    })
  }
  const note = await analyzer.makeNote({
    video: { title: '行列式' }, tags: [], evidence: visionOnlyEvidence, snapshot: noTransition,
    classification: { subjectLabel: '线性代数' }, coverage: visionOnlyCoverage,
  })
  assert.match(seenPrompt, /没有取得讲解正文/)
  assert.match(seenPrompt, /画面文字证据/)
  assert.match(seenPrompt, /\[F1\] 画面 0:12/)
  assert.match(seenPrompt, /2-画面/)
  assert.match(seenPrompt, /不等于讲师原话/)
  assert.equal(note.sections[0].points[0].evidenceIds[0], 'F1')
})

test('画面处理失败时记录缺失并继续原有笔记流程', async (t) => {
  const env = await makeService({ frameCapture: async () => { throw new Error('本地 OCR 引擎异常退出') } })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1', title: 'React Hooks 实战' })
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done', '画面失败不能把正常任务变成重试或失败')
  const video = env.store.getVideo(accepted.videoId)
  assert.equal(video.coverage.frameAvailable, false)
  assert.equal(video.coverage.frameStatus, 'failed')
  assert.match(video.coverage.frameReason, /OCR/)
  assert.ok(video.coverage.missing.some((x) => x.includes('画面文字提取未完成')))
  assert.match(video.coverage.note, /画面内容未能提取/)
  const note = env.store.getNote(accepted.videoId)
  assert.ok(note && note.note.sections.length > 0)
  const doc = env.store.getDocument(`video:${accepted.videoId}`)
  const text = readDocxText(doc.path)
  assert.match(text, /画面内容/)
  assert.match(text, /提取失败/)
  assert.doesNotMatch(text, /转写|字幕|OCR/i)
})

test('旧笔记与旧快照兼容，覆盖标签与运行设置开关正确', async (t) => {
  const evidence = buildEvidence({ desc: '这是足够长的旧视频简介，用于兼容测试。', subtitles: [{ fromMs: 1000, toMs: 5000, text: '旧笔记的讲解内容。' }], danmaku: [], comments: [], availability: { danmaku: true, comments: true } })
  const oldCoverage = {
    transcriptAvailable: true, transcriptSource: 'subtitle', descriptionAvailable: true,
    danmakuAvailable: true, commentsAvailable: true, transcriptSegments: 1, danmakuItems: 0, commentItems: 0,
    missing: [], note: '已取得课程讲解内容，并参考了视频简介、弹幕和评论。',
  }
  const legacy = coverageReport({ desc: '这是足够长的旧视频简介，用于兼容测试。', subtitles: [{ fromMs: 1000, toMs: 5000, text: '旧笔记的讲解内容。' }], danmaku: [], comments: [], availability: { danmaku: true, comments: true } }, evidence)
  assert.equal(legacy.frameStatus, 'not_collected')
  assert.equal(legacy.frameAvailable, false)
  assert.ok(!legacy.missing.some((x) => x.includes('画面')))
  const note = validateNote({
    summary: '旧笔记摘要内容完整。', takeaways: ['旧要点'],
    sections: [{ title: '旧主题', points: [{ text: '旧笔记的讲解内容。', evidenceIds: ['T1'] }], extensions: [{ title: '旧拓展', text: '结合旧讲解的说明。', advantages: ['优点'], howTo: ['步骤'], example: '例子', evidenceIds: ['T1'] }] }],
    pitfalls: [], audienceInsights: [], reviewQuestions: [],
  }, evidence)
  const base = tempRoot('legacy-doc')
  t.after(() => removeTemp(base))
  const view = buildVideoView({
    video: { id: 'BVOLD:1', bvid: 'BVOLD', cid: '1', page: 1, title: '旧课程', url: 'https://www.bilibili.com/video/BVOLD/', author: '老师', durationMs: 60000, createdAt: Date.now() },
    subject: { name: '旧学科' }, note, evidence, coverage: oldCoverage,
  })
  const outPath = join(base, 'legacy.docx')
  renderDocx({ python, scriptPath, data: view, outPath })
  const text = readDocxText(outPath)
  assert.match(text, /旧课程/)
  assert.match(text, /它是什么：/)
  assert.match(text, /已取得课程讲解内容/)
  assert.doesNotMatch(text, /画面内容/)
  assert.doesNotMatch(text, /转写|字幕/)

  assert.equal(frameEvidenceLabel({ count: 2, status: 'available', range: { fromMs: 20000, toMs: 95000 } }), '画面文字 2 · 00:20–01:35')
  assert.equal(frameEvidenceLabel({ count: 0, status: 'failed' }), '画面 未提取')
  assert.equal(frameEvidenceLabel({ count: 0, status: 'unavailable' }), '画面 本机不可用')
  assert.equal(frameEvidenceLabel({ count: 0, status: 'skipped' }), '画面 未采集')
  assert.equal(frameEvidenceLabel({ count: 0, status: 'empty' }), '画面 未识别到文字')
  assert.equal(frameEvidenceLabel({ count: 0, status: 'disabled' }), '画面 未启用')
  assert.equal(frameEvidenceLabel({ count: 0, status: 'not_collected' }), null)
  const cleaned = cleanCoverageNote('没有公开字幕，本地语音转写失败，OCR 未完成')
  assert.doesNotMatch(cleaned, /转写|字幕|OCR/i)
  assert.match(cleaned, /画面文字/)

  const storeBase = tempRoot('vision-settings')
  t.after(() => removeTemp(storeBase))
  const store = new TraceStore(join(storeBase, 'db.sqlite'))
  try {
    const settings = new RuntimeSettings(store, { pollIntervalMs: 10000, stablePolls: 2, vision: true })
    assert.equal(settings.get().vision, true)
    settings.patch({ vision: false })
    assert.equal(settings.get().vision, false)
    assert.throws(() => settings.patch({ vision: 'yes' }), /vision 必须是布尔值/)
    settings.patch({ vision: true })
    assert.equal(settings.get().vision, true)
  } finally { store.close() }
})

test('独立后台暴露画面状态与开关接口', async (t) => {
  const base = tempRoot('daemon-vision')
  const free = await new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const daemon = new CourseTraceDaemon({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), appPort: free, observationEnabled: false, transcription: 'off' })
  t.after(async () => { try { await daemon.stop() } catch { /* ignore */ } removeTemp(base) })
  const { url } = await daemon.start()
  const headers = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }
  let state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.vision.mode, 'auto')
  assert.equal(state.vision.available, false)
  assert.equal(state.vision.enabled, true)
  assert.equal(typeof state.vision.reason, 'string')
  assert.equal(state.settings.vision, true)
  const res = await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ vision: false }) })
  assert.equal(res.status, 200)
  state = await res.json()
  assert.equal(state.vision.enabled, false)
  assert.equal(state.settings.vision, false)
  assert.equal(daemon.service.visionEnabled, false)
  const bad = await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ vision: 'x' }) })
  assert.equal(bad.status, 400)
})
