import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL('../' + path, import.meta.url))
const pkg = JSON.parse(read('package.json'))

test('晴空蓝：清单、界面和离线矢量图一致', () => {
  assert.equal(pkg.icon, 'assets/logo.svg')
  assert.ok(pkg.files.includes('assets'))
  assert.equal(pkg.exports['./assets/*'], './assets/*')
  const svg = read(pkg.icon).toString()
  assert.match(svg, /晴空蓝/)
  const client = read('client.js').toString()
  assert.ok(client.includes(`const BRAND_SVG = '${svg}'`))
  assert.ok(client.includes("className:'flex env-title'},brandIcon(32)"))
  assert.ok(read('README.md').toString().includes('src="./' + pkg.icon + '"'))
})

test('晴空蓝：打包所需各尺寸为透明通道方形 PNG', () => {
  for (const n of [16, 20, 24, 28, 29, 32, 36, 40, 48, 60, 64, 72, 76, 80, 96, 120, 128, 144, 152, 180, 192, 256, 384, 512, 1024]) {
    const file = 'assets/icon-' + n + '.png'
    const png = read(file)
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file)
    assert.equal(png.readUInt32BE(16), n, file)
    assert.equal(png.readUInt32BE(20), n, file)
    assert.equal(png[25], 6, file)
  }
})
