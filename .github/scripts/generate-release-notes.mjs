#!/usr/bin/env node
/**
 * Generate structured GitHub Release notes for Kunyin Android & Desktop builds.
 *
 * Modes:
 *   --mode changelog : Extract/synthesize changelog section only (writes Markdown).
 *   --mode render    : Render full Release notes with changelog, asset checksums,
 *                      platform install guide, and build metadata.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function parseArgs(argv) {
  const opts = {
    mode: 'render',
    platform: '',
    version: '',
    versionCode: '',
    variant: 'release',
    sourceDir: '',
    sourceRef: '',
    sourceSha: '',
    customNotes: '',
    changelogFile: '',
    assetsDir: '',
    out: ''
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`)
      }
      return argv[++i]
    }
    switch (arg) {
      case '--mode':
        opts.mode = next().trim()
        break
      case '--platform':
        opts.platform = next().trim().toLowerCase()
        break
      case '--version':
        opts.version = next().trim()
        break
      case '--version-code':
        opts.versionCode = next().trim()
        break
      case '--variant':
        opts.variant = next().trim().toLowerCase() || 'release'
        break
      case '--source-dir':
        opts.sourceDir = next().trim()
        break
      case '--source-ref':
        opts.sourceRef = next().trim()
        break
      case '--source-sha':
        opts.sourceSha = next().trim()
        break
      case '--custom-notes':
        opts.customNotes = next()
        break
      case '--changelog-file':
        opts.changelogFile = next().trim()
        break
      case '--assets-dir':
        opts.assetsDir = next().trim()
        break
      case '--out':
        opts.out = next().trim()
        break
      default:
        throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (!['changelog', 'render'].includes(opts.mode)) {
    throw new Error(`Invalid --mode: ${opts.mode} (expected changelog or render)`)
  }
  if (!['android', 'desktop'].includes(opts.platform)) {
    throw new Error(`Invalid --platform: ${opts.platform} (expected android or desktop)`)
  }
  if (!opts.version) {
    throw new Error('--version is required')
  }
  if (!opts.out) {
    throw new Error('--out is required')
  }
  return opts
}

function normalizeVersion(raw) {
  return raw.trim().replace(/^[vV]+/, '')
}

function normalizeCustomNotes(raw) {
  if (!raw) return ''
  let text = raw.replace(/\r\n/g, '\n').trim()
  if (!text) return ''
  // workflow_dispatch single-line inputs often pass literal "\n"
  if (!text.includes('\n') && text.includes('\\n')) {
    text = text.replace(/\\n/g, '\n')
  }
  return text.trim()
}

function extractChangelogSection(sourceDir, platform, versionNorm) {
  if (!sourceDir) return ''
  const fileName = platform === 'android' ? 'LOG.md' : 'CHANGELOG.md'
  const filePath = join(sourceDir, fileName)
  if (!existsSync(filePath)) return ''

  const lines = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').split('\n')
  const targetLower = versionNorm.toLowerCase()

  let collecting = false
  const collected = []

  for (const line of lines) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(line)
    if (headingMatch) {
      if (collecting) break
      const headingText = headingMatch[1].trim()
      // Match headings like "v1.0.3", "1.1.0（相对 1.0.9）", "v1.1.1 - 2026-12-05"
      const tokenMatch = /^[vV]?([^\s（(]+)/.exec(headingText)
      const headingVer = tokenMatch ? normalizeVersion(tokenMatch[1]).toLowerCase() : ''
      if (headingVer && headingVer === targetLower) {
        collecting = true
      }
      continue
    }
    if (collecting) {
      collected.push(line)
    }
  }

  return collected.join('\n').trim()
}

function runGit(sourceDir, args) {
  try {
    return execFileSync('git', ['-C', sourceDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

function findPreviousTag(sourceDir, versionNorm) {
  const tagsRaw = runGit(sourceDir, ['tag', '--merged', 'HEAD', '--sort=-creatordate'])
  if (!tagsRaw) return ''
  const targetLower = versionNorm.toLowerCase()
  const tags = tagsRaw
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)

  for (const tag of tags) {
    const tagNorm = normalizeVersion(tag).toLowerCase()
    if (!tagNorm || tagNorm === targetLower) continue
    return tag
  }
  return ''
}

function shouldSkipCommit(subject) {
  const s = subject.trim()
  if (!s) return true
  if (/^(Release:\s*)?v?\d+\.\d+\.\d+(?:[-+._a-zA-Z0-9\u03b1-\u03c9]*)?$/i.test(s)) return true
  if (/^Merge\s+(branch|pull request|remote-tracking)\b/i.test(s)) return true
  if (/^chore\(release\):/i.test(s)) return true
  if (/^ci(?:\([^)]*\))?:/i.test(s)) return true
  return false
}

function classifyAndFormatCommit(subject) {
  const clean = subject.trim()
  const ccMatch = /^([a-zA-Z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/.exec(clean)
  if (ccMatch) {
    const type = ccMatch[1].toLowerCase()
    const scope = ccMatch[2] ? ccMatch[2].trim() : ''
    const desc = ccMatch[3].trim()
    const bullet = scope ? `- **${scope}**：${desc}` : `- ${desc}`
    if (type === 'feat' || type === 'add') return { group: 'feat', line: bullet }
    if (type === 'fix' || type === 'bugfix' || type === 'hotfix') return { group: 'fix', line: bullet }
    if (type === 'perf' || type === 'refactor' || type === 'style') return { group: 'opt', line: bullet }
    return { group: 'other', line: bullet }
  }

  if (/^(新增|添加|支持|上线)/.test(clean)) return { group: 'feat', line: `- ${clean}` }
  if (/^(修复|解决|修正|处理)/.test(clean)) return { group: 'fix', line: `- ${clean}` }
  if (/^(优化|重构|重制|改进|调整|完善|精简|升级)/.test(clean)) return { group: 'opt', line: `- ${clean}` }
  return { group: 'other', line: `- ${clean}` }
}

function buildChangelogFromGit(sourceDir, versionNorm) {
  if (!sourceDir || !existsSync(join(sourceDir, '.git'))) return ''

  const prevTag = findPreviousTag(sourceDir, versionNorm)
  const logArgs = ['log', '--no-merges', '--format=%s%x1e']
  if (prevTag) {
    logArgs.push(`${prevTag}..HEAD`)
  } else {
    logArgs.push('-n', '30')
  }

  const raw = runGit(sourceDir, logArgs)
  if (!raw) return ''

  const subjects = raw
    .split('\x1e')
    .map((item) => item.trim())
    .filter((item) => item && !shouldSkipCommit(item))

  if (subjects.length === 0) return ''

  const groups = {
    feat: [],
    fix: [],
    opt: [],
    other: []
  }

  const seen = new Set()
  for (const subj of subjects) {
    if (seen.has(subj)) continue
    seen.add(subj)
    const { group, line } = classifyAndFormatCommit(subj)
    groups[group].push(line)
  }

  const sections = []
  if (prevTag) {
    sections.push(`> 基于上一个版本 \`${prevTag}\` 至当前构建的提交记录自动整理。`)
  } else {
    sections.push('> 基于近期提交记录自动整理。')
  }

  const labels = [
    ['feat', '### ✨ 新增功能'],
    ['fix', '### 🐛 问题修复'],
    ['opt', '### ⚡ 优化与改进'],
    ['other', '### 🔧 其他更新']
  ]

  for (const [key, title] of labels) {
    if (groups[key].length > 0) {
      sections.push(`${title}\n${groups[key].join('\n')}`)
    }
  }

  return sections.length > 1 ? sections.join('\n\n') : ''
}

function generateChangelog(opts, versionNorm) {
  const custom = normalizeCustomNotes(process.env.CUSTOM_RELEASE_NOTES || opts.customNotes)
  if (custom) return custom

  const fromDoc = extractChangelogSection(opts.sourceDir, opts.platform, versionNorm)
  if (fromDoc) return fromDoc

  const fromGit = buildChangelogFromGit(opts.sourceDir, versionNorm)
  if (fromGit) return fromGit

  return '常规版本构建与维护更新。'
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(2)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function describeAsset(filename, platform) {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.apk')) {
    if (lower.includes('-kugou-')) {
      return { order: 2, label: 'Android · 酷狗包名 (`com.kugou.android`，支持小布语音直连/上岛)' }
    }
    if (lower.includes('-qqmusic-')) {
      return { order: 3, label: 'Android · QQ 音乐包名 (`com.tencent.qqmusic`，上岛白名单)' }
    }
    if (lower.includes('-netease-')) {
      return { order: 4, label: 'Android · 网易云包名 (`com.netease.cloudmusic`，上岛白名单)' }
    }
    if (lower.includes('-luna-')) {
      return { order: 5, label: 'Android · 汽水包名 (`com.luna.music`，上岛白名单)' }
    }
    return { order: 1, label: 'Android · 标准原版 (`com.ikunshare.music`)' }
  }
  if (lower.endsWith('.exe')) {
    return { order: 1, label: 'Windows (x64 安装包)' }
  }
  if (lower.endsWith('.msi')) {
    return { order: 2, label: 'Windows (MSI 安装包)' }
  }
  if (lower.endsWith('.dmg')) {
    return { order: 3, label: 'macOS (Apple Silicon 安装镜像)' }
  }
  if (lower.endsWith('-mac.zip') || (lower.endsWith('.zip') && lower.includes('mac'))) {
    return { order: 4, label: 'macOS (压缩包)' }
  }
  if (lower.endsWith('.appimage')) {
    return { order: 5, label: 'Linux (`x86_64` AppImage)' }
  }
  if (lower.endsWith('.deb')) {
    return { order: 6, label: 'Linux (Debian / Ubuntu `amd64`)' }
  }
  return {
    order: 99,
    label: platform === 'android' ? 'Android 附加产物' : '其他产物'
  }
}

function collectAssets(assetsDir, platform) {
  if (!assetsDir || !existsSync(assetsDir)) return []
  const files = readdirSync(assetsDir)
    .filter((name) => {
      const full = join(assetsDir, name)
      return statSync(full).isFile()
    })
    .map((name) => {
      const full = join(assetsDir, name)
      const buf = readFileSync(full)
      const md5 = createHash('md5').update(buf).digest('hex')
      const sha256 = createHash('sha256').update(buf).digest('hex')
      const meta = describeAsset(name, platform)
      return {
        name,
        size: formatBytes(buf.length),
        md5,
        sha256,
        order: meta.order,
        label: meta.label
      }
    })

  files.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
  return files
}

function formatCstTime(date = new Date()) {
  const cstMs = date.getTime() + 8 * 60 * 60 * 1000
  const d = new Date(cstMs)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} CST`
}

function buildInstallGuide(platform, assets) {
  if (platform === 'android') {
    const apkCount = assets.filter((a) => a.name.toLowerCase().endsWith('.apk')).length
    const lines = [
      '## 💡 安装说明',
      '- 支持 Android 7.0（API 24）及以上系统，内置 `arm64-v8a` 与 `armeabi-v7a` 双架构原生库，下载 APK 后直接安装即可。'
    ]
    if (apkCount > 1) {
      lines.push(
        '- **包名变体说明**：日常使用推荐安装标准原版（`com.ikunshare.music`）；若需使用 vivo 原子岛 / 系统灵动岛白名单，可选装任一未在手机上安装对应官方客户端的白名单包名版本（OPPO/一加小布语音直连请优先选择酷狗包名版本）。'
      )
    }
    lines.push('- 请核对文件 MD5 与上表一致，避免安装包损坏或被篡改。')
    return lines.join('\n')
  }

  const names = assets.map((a) => a.name.toLowerCase())
  const tips = []
  if (names.some((n) => n.endsWith('.exe') || n.endsWith('.msi'))) {
    tips.push('- **Windows**：下载 `-setup.exe` 双击运行安装向导，支持自定义安装路径与免管理员权限安装。')
  }
  if (names.some((n) => n.endsWith('.dmg') || n.endsWith('.zip'))) {
    tips.push('- **macOS**：将应用拖入「应用程序」目录；若首次打开提示“已损坏”或未通过公证，请在终端执行 `xattr -cr /Applications/坤音.app` 后重试。')
  }
  if (names.some((n) => n.endsWith('.appimage') || n.endsWith('.deb'))) {
    tips.push('- **Linux**：`.deb` 包可执行 `sudo apt install ./<文件名>.deb` 安装；`.AppImage` 赋予执行权限 `chmod +x <文件名>.AppImage` 后即可直接运行。')
  }

  if (tips.length === 0) return ''
  return ['## 💡 安装说明', ...tips].join('\n')
}

function renderReleaseNotes(opts, versionNorm, changelog) {
  const assets = collectAssets(opts.assetsDir, opts.platform)
  const platformTitle = opts.platform === 'android' ? '坤音 Android 客户端' : '坤音桌面端'
  const isDebug = opts.variant === 'debug'

  const lines = []
  lines.push(`${platformTitle} **v${versionNorm}** 构建发布。`)
  lines.push('')
  lines.push('## 📋 更新内容')
  lines.push(changelog.trim())
  lines.push('')
  lines.push('## 📦 下载与校验')

  if (assets.length > 0) {
    lines.push('| 平台 / 架构 | 文件名 | 大小 | MD5 |')
    lines.push('| --- | --- | --- | --- |')
    for (const a of assets) {
      lines.push(`| ${a.label} | \`${a.name}\` | ${a.size} | \`${a.md5}\` |`)
    }
    lines.push('')
    lines.push('<details>')
    lines.push('<summary>🔐 SHA-256 校验值（点击展开）</summary>')
    lines.push('')
    lines.push('```text')
    for (const a of assets) {
      lines.push(`${a.sha256}  ${a.name}`)
    }
    lines.push('```')
    lines.push('</details>')
  } else {
    lines.push('暂无附带构建产物。')
  }

  const guide = buildInstallGuide(opts.platform, assets)
  if (guide) {
    lines.push('')
    lines.push(guide)
  }

  lines.push('')
  lines.push('## ℹ️ 构建信息')
  if (opts.platform === 'android' && opts.versionCode) {
    lines.push(`- **版本号**：\`v${versionNorm}\` (versionCode \`${opts.versionCode}\`)`)
  } else {
    lines.push(`- **版本号**：\`v${versionNorm}\``)
  }
  lines.push(
    `- **构建变体**：${isDebug ? 'Debug（调试构建）' : 'Release（原生协议已启用 amice 加固）'}`
  )
  const srcParts = []
  if (opts.sourceRef) srcParts.push(`\`${opts.sourceRef}\``)
  if (opts.sourceSha) srcParts.push(`(\`${opts.sourceSha}\`)`)
  if (srcParts.length > 0) {
    lines.push(`- **源码基线**：${srcParts.join(' ')}`)
  }
  lines.push(`- **发布时间**：${formatCstTime()}`)

  return lines.join('\n') + '\n'
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const versionNorm = normalizeVersion(opts.version)
  const outPath = resolve(opts.out)
  mkdirSync(dirname(outPath), { recursive: true })

  let changelog = ''
  if (opts.changelogFile && existsSync(opts.changelogFile)) {
    changelog = readFileSync(opts.changelogFile, 'utf8').trim()
  }
  if (!changelog) {
    changelog = generateChangelog(opts, versionNorm)
  }

  if (opts.mode === 'changelog') {
    writeFileSync(outPath, changelog + '\n', 'utf8')
    return
  }

  const fullNotes = renderReleaseNotes(opts, versionNorm, changelog)
  writeFileSync(outPath, fullNotes, 'utf8')
}

main()
