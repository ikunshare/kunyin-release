#!/usr/bin/env node
/**
 * 将构建产物通过 ikun-music-api-server 的 CI 发布接口直传到阿里云盘并更新前台下载清单。
 *
 * 流程：
 *   1. 扫描 --assets-dir，流式计算每个文件的 size / md5 / sha256 / sha1 / pre_hash；
 *   2. POST /api/ci/release/upload-url 申请阿里云盘分片直传 URL；
 *   3. 直接 PUT 各分片到阿里云盘 OSS 预签名链接（支持失败重试与超时续签）；
 *   4. POST /api/ci/release/complete 通知云盘合并分片并清理旧同名文件；
 *   5. POST /api/ci/release/publish 上报版本元数据与全部产物校验值，前台下载页立即可见。
 *
 * 仅使用 Node.js 20+ 原生 API，无第三方依赖。
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { join } from 'node:path'

const PART_RETRY_ATTEMPTS = 3
const API_RETRY_ATTEMPTS = 3
const REFRESH_URL_AFTER_MS = 45 * 60 * 1000

function parseArgs(argv) {
  const opts = {
    apiBase: (process.env.KUNYIN_RELEASE_API_URL || '').trim(),
    ciToken: (process.env.KUNYIN_RELEASE_CI_TOKEN || '').trim(),
    platform: '',
    tag: '',
    version: '',
    versionCode: '',
    title: '',
    variant: 'release',
    prerelease: false,
    sourceRef: '',
    sourceSha: '',
    changelogFile: '',
    notesFile: '',
    assetsDir: ''
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    switch (arg) {
      case '--api-base':
        opts.apiBase = next().trim()
        break
      case '--ci-token':
        opts.ciToken = next().trim()
        break
      case '--platform':
        opts.platform = next().trim().toLowerCase()
        break
      case '--tag':
        opts.tag = next().trim()
        break
      case '--version':
        opts.version = next().trim()
        break
      case '--version-code':
        opts.versionCode = next().trim()
        break
      case '--title':
        opts.title = next().trim()
        break
      case '--variant':
        opts.variant = next().trim().toLowerCase() || 'release'
        break
      case '--prerelease':
        opts.prerelease = next().trim().toLowerCase() === 'true'
        break
      case '--source-ref':
        opts.sourceRef = next().trim()
        break
      case '--source-sha':
        opts.sourceSha = next().trim()
        break
      case '--changelog-file':
        opts.changelogFile = next().trim()
        break
      case '--notes-file':
        opts.notesFile = next().trim()
        break
      case '--assets-dir':
        opts.assetsDir = next().trim()
        break
      default:
        throw new Error(`Unknown argument: ${arg}`)
    }
  }

  opts.apiBase = opts.apiBase.replace(/\/+$/, '')
  if (!opts.apiBase) throw new Error('Missing --api-base or KUNYIN_RELEASE_API_URL')
  if (!opts.ciToken) throw new Error('Missing --ci-token or KUNYIN_RELEASE_CI_TOKEN')
  if (!['android', 'desktop'].includes(opts.platform)) {
    throw new Error(`Invalid --platform: ${opts.platform} (expected android or desktop)`)
  }
  if (!opts.tag) throw new Error('Missing --tag')
  if (!opts.version) throw new Error('Missing --version')
  if (!opts.assetsDir || !existsSync(opts.assetsDir)) {
    throw new Error(`Assets directory does not exist: ${opts.assetsDir}`)
  }
  return opts
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(2)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

async function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const md5 = createHash('md5')
    const sha256 = createHash('sha256')
    const sha1 = createHash('sha1')
    const preSha1 = createHash('sha1')
    let preRemaining = 1024
    let size = 0

    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => {
      size += chunk.length
      md5.update(chunk)
      sha256.update(chunk)
      sha1.update(chunk)
      if (preRemaining > 0) {
        const take = Math.min(preRemaining, chunk.length)
        preSha1.update(chunk.subarray(0, take))
        preRemaining -= take
      }
    })
    stream.on('error', reject)
    stream.on('end', () => {
      resolve({
        size,
        md5: md5.digest('hex'),
        sha256: sha256.digest('hex'),
        sha1: sha1.digest('hex'),
        preHash: preSha1.digest('hex')
      })
    })
  })
}

async function callServerAPI(opts, apiPath, payload) {
  const url = `${opts.apiBase}${apiPath}`
  let lastErr = null

  for (let attempt = 1; attempt <= API_RETRY_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CI-Token': opts.ciToken
        },
        body: JSON.stringify(payload)
      })

      const text = await res.text()
      let json = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = null
      }

      if (res.ok && json && json.code === 200) {
        return json.data
      }

      const msg = (json && (json.message || json.error)) || text.slice(0, 300) || `HTTP ${res.status}`
      const err = new Error(`API ${apiPath} failed (HTTP ${res.status}): ${msg}`)
      // 4xx 客户端或鉴权错误直接失败，不无意义重试
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw err
      }
      lastErr = err
    } catch (err) {
      if (err instanceof Error && /HTTP 4(?!29)\d\d/.test(err.message)) {
        throw err
      }
      lastErr = err
    }

    if (attempt < API_RETRY_ATTEMPTS) {
      const delayMs = 1500 * attempt
      console.warn(`  [retry ${attempt}/${API_RETRY_ATTEMPTS}] ${apiPath}: ${lastErr?.message}，${delayMs}ms 后重试`)
      await sleep(delayMs)
    }
  }

  throw lastErr || new Error(`API ${apiPath} failed`)
}

async function putPartWithRetry(uploadUrl, chunk, partNumber, totalParts) {
  let lastErr = null
  for (let attempt = 1; attempt <= PART_RETRY_ATTEMPTS; attempt++) {
    try {
      // 注意：阿里云盘预签名 OSS URL 未签名 Content-Type，直接传 Buffer 不附加额外 Content-Type 头
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(chunk.byteLength)
        },
        body: chunk
      })
      if (res.status === 200 || res.status === 409) {
        return
      }
      const errText = await res.text().catch(() => '')
      lastErr = new Error(`part ${partNumber}/${totalParts} PUT HTTP ${res.status}: ${errText.slice(0, 200)}`)
    } catch (err) {
      lastErr = err
    }

    if (attempt < PART_RETRY_ATTEMPTS) {
      const delayMs = 1000 * (2 ** (attempt - 1))
      console.warn(`  [part ${partNumber}/${totalParts} retry ${attempt}/${PART_RETRY_ATTEMPTS}] ${lastErr?.message}，${delayMs}ms 后重试`)
      await sleep(delayMs)
    }
  }
  throw lastErr || new Error(`part ${partNumber}/${totalParts} upload failed`)
}

async function uploadSingleAsset(opts, fileName, filePath) {
  const hashes = await hashFile(filePath)
  console.log(`\n→ 开始上传 ${fileName} (${formatBytes(hashes.size)}, md5=${hashes.md5.slice(0, 12)}...)`)

  const session = await callServerAPI(opts, '/api/ci/release/upload-url', {
    platform: opts.platform,
    tag: opts.tag,
    version: opts.version,
    filename: fileName,
    size: hashes.size,
    pre_hash: hashes.preHash
  })

  if (!session || !session.file_id) {
    throw new Error(`服务端未返回有效的 file_id (${fileName})`)
  }

  let parts = Array.isArray(session.part_info_list) ? session.part_info_list : []
  const partSize = Number(session.part_size) || 20 * 1024 * 1024

  if (session.rapid_upload) {
    console.log(`  命中阿里云盘秒传，跳过分片上传 (file_id=${session.file_id})`)
  } else {
    if (parts.length === 0) {
      throw new Error(`服务端未返回分片上传链接 (${fileName})`)
    }
    let urlIssuedAt = Date.now()
    const fh = await openFile(filePath, 'r')
    try {
      let offset = 0
      for (let i = 0; i < parts.length; i++) {
        if (Date.now() - urlIssuedAt > REFRESH_URL_AFTER_MS) {
          console.log('  分片上传链接临近过期，向服务端申请续签...')
          const refreshed = await callServerAPI(opts, '/api/ci/release/upload-url/refresh', {
            file_id: session.file_id,
            upload_id: session.upload_id,
            part_count: parts.length
          })
          if (Array.isArray(refreshed?.part_info_list) && refreshed.part_info_list.length === parts.length) {
            parts = refreshed.part_info_list
            urlIssuedAt = Date.now()
          }
        }

        const remain = hashes.size - offset
        const length = Math.min(partSize, remain)
        if (length <= 0) break

        const buf = Buffer.allocUnsafe(length)
        let filled = 0
        while (filled < length) {
          const { bytesRead } = await fh.read(buf, filled, length - filled, offset + filled)
          if (bytesRead <= 0) {
            throw new Error(`读取文件分片意外结束: ${fileName} (offset=${offset + filled})`)
          }
          filled += bytesRead
        }

        const part = parts[i]
        if (!part?.upload_url) {
          throw new Error(`第 ${i + 1} 分片缺少 upload_url (${fileName})`)
        }
        await putPartWithRetry(part.upload_url, buf, part.part_number || i + 1, parts.length)
        offset += length
        console.log(`  分片 ${i + 1}/${parts.length} 上传完成 (${formatBytes(offset)}/${formatBytes(hashes.size)})`)
      }
    } finally {
      await fh.close()
    }
  }

  const completed = await callServerAPI(opts, '/api/ci/release/complete', {
    platform: opts.platform,
    tag: opts.tag,
    parent_file_id: session.parent_file_id || '',
    file_id: session.file_id,
    upload_id: session.upload_id || '',
    filename: fileName
  })

  const finalFileId = completed?.file_id || session.file_id
  console.log(`✓ 完成上传 ${fileName} -> file_id=${finalFileId}`)

  return {
    folderId: completed?.parent_file_id || session.parent_file_id || '',
    asset: {
      name: fileName,
      file_id: finalFileId,
      parent_file_id: completed?.parent_file_id || session.parent_file_id || '',
      size: hashes.size,
      md5: hashes.md5,
      sha256: hashes.sha256,
      sha1: hashes.sha1
    }
  }
}

function readChangelog(opts) {
  if (opts.changelogFile && existsSync(opts.changelogFile)) {
    const text = readFileSync(opts.changelogFile, 'utf8').trim()
    if (text) return text
  }
  if (opts.notesFile && existsSync(opts.notesFile)) {
    const text = readFileSync(opts.notesFile, 'utf8').trim()
    if (text) return text
  }
  return ''
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const names = readdirSync(opts.assetsDir)
    .filter((name) => statSync(join(opts.assetsDir, name)).isFile())
    .sort((a, b) => a.localeCompare(b))

  if (names.length === 0) {
    throw new Error(`No files found in assets directory: ${opts.assetsDir}`)
  }

  console.log(`准备上传 ${opts.platform} ${opts.tag}（共 ${names.length} 个产物）至 ${opts.apiBase}`)

  const assets = []
  let folderId = ''
  for (const name of names) {
    const res = await uploadSingleAsset(opts, name, join(opts.assetsDir, name))
    if (!folderId && res.folderId) {
      folderId = res.folderId
    }
    assets.push(res.asset)
  }

  const changelog = readChangelog(opts)
  console.log(`\n→ 提交版本发布清单 (${opts.platform} / ${opts.tag}, ${assets.length} 个文件)...`)
  const published = await callServerAPI(opts, '/api/ci/release/publish', {
    platform: opts.platform,
    tag: opts.tag,
    version: opts.version,
    version_code: opts.versionCode,
    title: opts.title,
    variant: opts.variant,
    prerelease: opts.prerelease,
    source_ref: opts.sourceRef,
    source_sha: opts.sourceSha,
    changelog,
    folder_id: folderId,
    assets
  })

  console.log(`✓ 云盘发布完成：${published?.title || opts.tag}（当前清单共 ${published?.assets?.length ?? assets.length} 个安装包）`)
}

main().catch((err) => {
  console.error(`::error::上传至坤音服务端（阿里云盘）失败: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
