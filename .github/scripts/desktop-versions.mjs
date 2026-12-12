// gh api --paginate --slurp 输出分页数组。保留 GitHub Releases 的字段名，
// 桌面端可以用同一套代码解析静态清单和 GitHub API 的响应。
import { readFileSync } from 'node:fs'

const pages = JSON.parse(readFileSync(0, 'utf8'))
const stable = pages.flat().filter(({ draft, prerelease, tag_name }) =>
  !draft && !prerelease && /^desktop-v\d+\.\d+\.\d+$/.test(tag_name)
)
stable.sort((a, b) => b.tag_name.localeCompare(a.tag_name, 'en', { numeric: true }))

// 同一版本可以分多次上传。每种安装包只保留当前可下载的最高版本。
const remaining = new Set(['-setup.exe', '.dmg', '.AppImage', '_amd64.deb'])
const releases = []
for (const { tag_name, body, assets } of stable) {
  const version = tag_name.slice('desktop-v'.length)
  const files = []
  for (const suffix of remaining) {
    const prefix = suffix === '_amd64.deb' ? 'kunyin-desktop_' : 'kunyin-desktop-'
    const name = prefix + version + suffix
    const asset = assets.find(a => a.name === name && a.state === 'uploaded')
    if (!asset || !asset.size || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) continue
    files.push({ name, state: asset.state, size: asset.size, digest: asset.digest })
    remaining.delete(suffix)
  }
  if (files.length) releases.push({ tag_name, body, assets: files })
  if (!remaining.size) break
}
console.log(JSON.stringify(releases, null, 2))
