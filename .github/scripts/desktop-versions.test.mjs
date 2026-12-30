import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

function buildIndex(...pages) {
  const script = fileURLToPath(new URL('./desktop-versions.mjs', import.meta.url))
  return JSON.parse(execFileSync(process.execPath, [script], { input: JSON.stringify(pages) }))
}

function release(version, options = {}) {
  const assets = [
    `kunyin-desktop-${version}-setup.exe`,
    `kunyin-desktop-${version}-arm64.dmg`,
    `kunyin-desktop-${version}-x64.dmg`,
    `kunyin-desktop-${version}.dmg`,
    `kunyin-desktop-${version}.AppImage`,
    `kunyin-desktop_${version}_amd64.deb`,
    `kunyin-desktop_${version}_arm64.deb`,
    `kunyin-desktop-${version}.x86_64.rpm`,
    `kunyin-desktop-${version}.aarch64.rpm`,
    `kunyin-desktop-${version}-x64.pacman`,
    `kunyin-desktop-${version}-aarch64.pacman`
  ].map(name => ({ name, state: 'uploaded', size: 42, digest: 'sha256:' + 'a'.repeat(64) }))
  return { tag_name: 'desktop-v' + version, body: '更新说明', assets, ...options }
}

test('跨页按安装格式选最高版本，允许单平台补发和乱序重跑', () => {
  const old = release('1.9.0')
  const win = release('1.10.0')
  win.assets = win.assets.slice(0, 1)
  const expected = [win, { ...old, assets: old.assets.slice(1) }]
  assert.deepEqual(buildIndex([old], [win, release('1.8.0')]), expected)
  assert.deepEqual(buildIndex([win, old]), expected)
  assert.deepEqual(buildIndex([old, release('1.10.0')]), [release('1.10.0')])
})

test('忽略 Android、草稿、预发布版和不可用的安装包', () => {
  const invalid = release('3.0.0')
  invalid.assets = invalid.assets.slice(0, 4)
  invalid.assets[0].state = 'starter'
  invalid.assets[1].digest = null
  invalid.assets[2].size = 0
  invalid.assets[3].name = 'another-file.deb'
  assert.deepEqual(buildIndex([
    release('9.0.0', { tag_name: 'android-v9.0.0' }),
    release('8.0.0', { draft: true }),
    release('7.0.0', { prerelease: true }),
    release('6.0.0-beta.1'),
    invalid
  ]), [])
})
