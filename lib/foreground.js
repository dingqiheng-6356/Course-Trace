import { cleanTitle, normTitle, parseBvUrl } from './util.js'

export const BROWSER_PROCESSES = new Set([
  'chrome', 'msedge', 'edge', 'firefox', 'iexplore', 'opera', 'brave', 'chromium',
  'vivaldi', 'yandex', 'librewolf', 'waterfox',
  '360chrome', '360se', '360browser', 'qqbrowser', 'sogouexplorer', 'maxthon', 'ucbrowser', 'quark',
  'bilibili', '哔哩哔哩',
])

export const BILI_CLIENT_PROCESSES = new Set(['bilibili', '哔哩哔哩'])

/**
 * 前台窗口采样：标题和进程用 Win32 取得；地址栏通过 Windows UI Automation
 * 只读取得。地址栏读取失败不会影响标题采样，后续会走受限的标题反查。
 */
export const FOREGROUND_PS1 = String.raw`param([string]$OutFile)
Add-Type -ErrorAction SilentlyContinue @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class CourseTraceFg {
  public class WindowInfo {
    public long Hwnd;
    public string Title;
    public uint Pid;
  }
  public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  public static List<WindowInfo> VisibleWindows() {
    var windows = new List<WindowInfo>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr lParam) {
      if (!IsWindowVisible(hwnd)) return true;
      var title = new StringBuilder(1024);
      GetWindowText(hwnd, title, title.Capacity);
      if (title.Length == 0) return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      windows.Add(new WindowInfo { Hwnd = hwnd.ToInt64(), Title = title.ToString(), Pid = pid });
      return true;
    }, IntPtr.Zero);
    return windows;
  }
}
"@
$h = [CourseTraceFg]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 1024
[void][CourseTraceFg]::GetWindowText($h, $sb, 1024)
$procId = 0
[void][CourseTraceFg]::GetWindowThreadProcessId($h, [ref]$procId)
$pname = (Get-Process -Id $procId -ErrorAction SilentlyContinue).ProcessName
$title = $sb.ToString()
$url = ''
try {
  Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
  if ($root) {
    $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $edits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    $fallback = ''
    foreach ($e in $edits) {
      try {
        $pattern = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $value = [string]$pattern.Current.Value
        if ($value -match '^https?://') {
          if ($value -match 'bilibili\.com') { $url = $value; break }
          if (-not $fallback) { $fallback = $value }
        }
      } catch {}
    }
    if (-not $url) { $url = $fallback }
  }
} catch {}
$title = $title -replace [Environment]::NewLine, ' '
$url = $url -replace [Environment]::NewLine, ''
$allowed = @('chrome','msedge','edge','firefox','iexplore','opera','brave','chromium','vivaldi','yandex','librewolf','waterfox','360chrome','360se','360browser','qqbrowser','sogouexplorer','maxthon','ucbrowser','quark','bilibili')
# PowerShell 5.1 读取无 BOM 的 UTF-8 脚本时会按系统代码页解码。这里用码点构造
# “哔哩哔哩”进程名，不把中文直接写进脚本，避免候选过滤条件静默失效。
$allowed += (-join ([char[]]@(0x54D4,0x54E9,0x54D4,0x54E9)))
$processNames = @{}
foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) { $processNames[[string]$p.Id] = $p.ProcessName }
# 哔哩哔哩客户端的窗口标题只有视频标题，遇到同名视频时无法唯一定位。客户端日志在
# 打开播放窗口时会记录 bvid；只提取这一处 bvid，不读取或输出日志里的其他内容。
$biliClientVideo = ''
try {
  $biliLog = Join-Path $env:APPDATA 'bilibili\logs\main.log'
  if (Test-Path -LiteralPath $biliLog) {
    $stream = [IO.File]::Open($biliLog, 'Open', 'Read', 'ReadWrite')
    try {
      $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
      $logText = $reader.ReadToEnd()
      $reader.Dispose()
    } finally { $stream.Dispose() }
    $opened = [regex]::Matches($logText, 'Open player window: \{[^\r\n]*?"bvid":"(BV[0-9A-Za-z]{10})"')
    if ($opened.Count -gt 0) { $biliClientVideo = $opened[$opened.Count - 1].Groups[1].Value }
  }
} catch {}
$isBiliClient = (([string]$pname).ToLower() -eq 'bilibili') -or (([string]$pname) -ceq (-join ([char[]]@(0x54D4,0x54E9,0x54D4,0x54E9))))
$candidateRows = @(foreach ($w in [CourseTraceFg]::VisibleWindows()) {
  $procName = $processNames[[string]$w.Pid]
  if ($procName -and ($allowed -contains ([string]$procName).ToLower())) {
    $row = [pscustomobject]@{ proc = $procName; title = $w.Title }
    $isBiliClientWindow = (([string]$procName).ToLower() -eq 'bilibili') -or (([string]$procName) -ceq (-join ([char[]]@(0x54D4,0x54E9,0x54D4,0x54E9))))
    if ($biliClientVideo -and $isBiliClientWindow) { Add-Member -InputObject $row -NotePropertyName bvid -NotePropertyValue $biliClientVideo }
    $row
  }
})
$candidates = @($candidateRows | Sort-Object proc,title -Unique)
$candidateJson = ConvertTo-Json -InputObject @($candidates) -Compress -Depth 3
$bvid = ''
if ($isBiliClient -and $biliClientVideo) { $bvid = $biliClientVideo }
$text = "TITLE=" + $title + [Environment]::NewLine + "PROC=" + $pname + [Environment]::NewLine + "URL=" + $url + [Environment]::NewLine + "BVID=" + $bvid + [Environment]::NewLine + "CANDIDATES=" + $candidateJson + [Environment]::NewLine
[System.IO.File]::WriteAllText($OutFile, $text, (New-Object System.Text.UTF8Encoding($false)))
`

export function parseForeground(text) {
  const source = String(text || '').replace(/^\uFEFF/, '')
  const get = (name) => (source.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1] ?? '').trim()
  const positivePage = (value) => {
    const number = Number(value)
    return Number.isInteger(number) && number > 0 ? number : null
  }
  let candidates = []
  try {
    const parsed = JSON.parse(get('CANDIDATES') || '[]')
    candidates = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : [])
      .filter((x) => x && typeof x.title === 'string' && typeof x.proc === 'string')
      .map((x) => ({ title: x.title, proc: x.proc, bvid: typeof x.bvid === 'string' ? x.bvid : null, page: positivePage(x.page) }))
  } catch { /* older probe output has no candidates */ }
  return { title: get('TITLE'), proc: get('PROC'), url: get('URL'), bvid: get('BVID'), page: positivePage(get('PAGE')), candidates }
}

export function isBrowserProc(proc) {
  return BROWSER_PROCESSES.has(String(proc || '').toLowerCase().replace(/\.exe$/i, ''))
}

export function isBiliClientProc(proc) {
  return BILI_CLIENT_PROCESSES.has(String(proc || '').toLowerCase().replace(/\.exe$/i, ''))
}

/**
 * 把一个前台窗口观察转成课程候选。确认是 B 站视频地址时，`bvid` 是权威身份；
 * 读不到地址时只产生标题候选，由唯一性校验决定是否接受。
 */
export function signalFromObservation(obs, minTitleLen = 4) {
  if (!obs || !isBrowserProc(obs.proc)) return null
  const rawTitle = String(obs.title || '').trim()
  const url = String(obs.url || '').trim()
  const trustedClient = isBiliClientProc(obs.proc)
  const parsed = url ? parseBvUrl(url) : null
  if (parsed) {
    const title = cleanTitle(rawTitle)
    return { source: 'foreground-url', bvid: parsed.id, page: parsed.page, url: parsed.url, title: title.length >= minTitleLen ? title : '' }
  }
  // 当前浏览器已读到一个非视频地址：搜索页、首页、动态页不是课程。
  if (!trustedClient && /^https?:\/\//i.test(url)) return null
  if (!trustedClient && !/哔哩哔哩|bilibili/i.test(rawTitle)) return null
  const title = cleanTitle(rawTitle)
  if (title.length < minTitleLen) return null
  if (!trustedClient && (/^(哔哩哔哩|bilibili)|搜索|首页|热门|番剧|影视|直播|课堂|动态|消息/i.test(title) || /哔哩哔哩|bilibili/i.test(title))) return null
  if (trustedClient && (/^(哔哩哔哩|bilibili)(\s*[（(]|\s*[-—|]|$)/i.test(title) || /^(哔哩哔哩|bilibili).*(首页|搜索|热门|我的|动态|消息)/i.test(title))) return null
  const clientVideoId = /^BV[0-9A-Za-z]{10}$/.test(String(obs.bvid || '')) ? String(obs.bvid) : null
  if (clientVideoId) {
    const page = Number(obs.page) > 0 ? Number(obs.page) : 1
    return {
      source: trustedClient ? 'bilibili-client-video' : 'foreground-video',
      bvid: clientVideoId,
      page,
      url: `https://www.bilibili.com/video/${clientVideoId}/?p=${page}`,
      title,
    }
  }
  return { source: trustedClient ? 'bilibili-client-title' : 'foreground-title', title }
}

/**
 * 优先采用前台视频窗口；若前台只是聊天/工作软件，则从本轮同时枚举到的
 * B 站桌面客户端或浏览器窗口里选一个最像视频的候选。这样小窗播放、后台
 * 窗口或被其他窗口盖住的客户端都能被识别，同时只保留一个稳定候选项。
 */
export function selectSignalFromObservation(obs, minTitleLen = 4) {
  if (!obs) return null
  const seen = new Set()
  const all = [
    { title: obs.title, proc: obs.proc, url: obs.url, bvid: obs.bvid || null, page: obs.page || null, foreground: true },
    ...(Array.isArray(obs.candidates) ? obs.candidates.map((x) => ({ ...x, url: '', foreground: false })) : []),
  ]
  let best = null
  let bestScore = -Infinity
  for (const candidate of all) {
    const dedupe = `${candidate.proc}|${candidate.title}|${candidate.url}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    const signal = signalFromObservation(candidate, minTitleLen)
    if (!signal) continue
    let score = (candidate.foreground ? 100 : 0) + (isBiliClientProc(candidate.proc) ? 60 : 0) + (signal.bvid ? 25 : 0) + Math.min(signal.title.length, 60) / 10
    if (score > bestScore) { bestScore = score; best = signal }
  }
  return best
}

export function observationKey(signal) {
  if (!signal) return ''
  if (signal.bvid) return `bv:${signal.bvid}:${signal.page || 1}`
  return `title:${normTitle(signal.title)}`
}
