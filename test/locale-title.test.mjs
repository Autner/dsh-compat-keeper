import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runFullAudit } from '../src/core/checker.js'

async function plugin(t, files, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-locales-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profileDir = join(root, 'profile')
  const name = 'demo-rewind'
  const dir = join(profileDir, 'node_modules', name)
  const write = (path, obj) => writeFileSync(path, JSON.stringify(obj))
  mkdirSync(dir, { recursive: true })
  write(join(profileDir, 'package.json'), {
    dsh: { profile: { bundles: [name] } }, dependencies: { [name]: '1.0.0' },
  })
  write(join(dir, 'package.json'), { name, version: '1.0.0', ...extra })
  for (const [file, title] of Object.entries(files)) {
    const [folder, locale] = file.split('/')
    mkdirSync(join(dir, folder), { recursive: true })
    write(join(dir, folder, locale + '.json'), { meta: { title } })
  }
  const { plugins } = await runFullAudit({
    profileDir, guardDir: join(root, 'guard'), writeChanges: false,
    selfCheck: { ok: true, runtime: { runtimeVersion: '0.4.1', builtinPackages: new Map() } },
  })
  return plugins[0]
}

test('Chinese title wins over shared kanji, retaining all search aliases', async t => {
  const p = await plugin(t, {
    'locale/ja': '会話の巻き戻し', 'locale/en': 'Conversation rewind', 'locale/zh': '对话回退',
  })
  assert.equal(p.zhTitle, '对话回退')
  assert.deepEqual(new Set(p.displayNames), new Set(['会話の巻き戻し', 'Conversation rewind', '对话回退']))
})

test('Simplified Chinese outranks other variants across both locale directories', async t => {
  const p = await plugin(t, {
    'locale/zh-TW': '對話回退', 'locale/zh': '回退', 'locales/zh_Hans': '简体回退', 'locales/zh_CN': '对话回退',
  })
  assert.equal(p.zhTitle, '对话回退')
})

test('No Chinese locale: use the English title rather than Japanese kanji', async t => {
  const p = await plugin(t, { 'locale/ja': '履歴', 'locale/en': 'History' })
  assert.equal(p.zhTitle, undefined)
  assert.equal(p.defaultTitle, 'History')
})

test('Localized manifest title is read as text, not an object string', async t => {
  const p = await plugin(t, {}, { displayName: { ja: '履歴', 'zh-Hans': '历史' } })
  assert.equal(p.zhTitle, '历史')
  assert.ok(!p.displayNames.includes('[object Object]'))
})

test('English locale priority is stable even when a Japanese manifest title comes first', async t => {
  const p = await plugin(t, {
    'locale/en_GB': 'Undo', 'locales/en-US': 'Rewind', 'locale/zh_CN': '对话回退',
  }, { displayName: '会話の巻き戻し' })
  assert.equal(p.enTitle, 'Rewind')
  assert.equal(p.defaultTitle, 'Rewind')
  assert.equal(p.zhTitle, '对话回退')
  assert.ok(p.displayNames.includes('会話の巻き戻し'))
})

test('English variants in manifest entries are usable without an en.json file', async t => {
  const p = await plugin(t, {}, { displayName: { ja: '履歴', en_AU: 'History' } })
  assert.equal(p.enTitle, 'History')
  assert.equal(p.zhTitle, undefined)
})
