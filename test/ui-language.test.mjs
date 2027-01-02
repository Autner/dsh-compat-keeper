import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const key = 'dsh-environment-manager.language'
function load(storage) {
  let api
  const window = {
    localStorage: storage,
    __ModuleLoader__: { load: module => { api = module.factory(() => ({})) } },
  }
  // Expose private helpers in this VM only. Do not mount DSH or issue any requests.
  const source = client.replace('inject: [],', 'inject: [], setLanguage, subscribeLanguage, tr, localizedTitle, message, pluginReason,')
  runInNewContext(source, { window })
  return api
}
function store(initial) {
  const items = new Map(initial ? [[key, initial]] : [])
  return { items, getItem: k => items.get(k), setItem: (k,v) => items.set(k,v) }
}

test('UI defaults to Chinese; rejects invalid values and never writes on startup', () => {
  for (const initial of [undefined, 'ja', 'zh-TW', 'auto', 'en-US']) {
    const storage = store(initial)
    const api = load(storage)
    api.setLanguage('ja')
    assert.equal(api.tr('中文', 'English'), '中文')
    assert.equal(storage.items.get(key), initial)
  }
})

test('English and Chinese changes notify live views, persist and leave other keys alone', () => {
  const storage = store()
  storage.items.set('host.language', 'de')
  const api = load(storage)
  let renders = 0
  const stop = api.subscribeLanguage(() => renders++)
  api.setLanguage('en')
  assert.equal(load(storage).tr('中文', 'English'), 'English')
  stop()
  api.setLanguage('zh')
  assert.equal(renders, 1)
  assert.equal(load(storage).tr('中文', 'English'), '中文')
  assert.deepEqual([...storage.items], [['host.language', 'de'], [key, 'zh']])
})

test('Storage errors still allow switching for this session', () => {
  const api = load({ getItem() { throw Error() }, setItem() { throw Error() } })
  assert.equal(api.tr('中文', 'English'), '中文')
  api.setLanguage('en')
  assert.equal(api.tr('中文', 'English'), 'English')
})

test('Localized labels do not leak kana or choose the first arbitrary search alias', () => {
  const api = load(store())
  const p = { id: 'rewind', defaultTitle: '会話の巻き戻し', displayNames: ['履歴'] }
  assert.equal(api.localizedTitle(p), 'rewind')
  p.zhTitle = '对话回退'
  assert.equal(api.localizedTitle(p), p.zhTitle)
  api.setLanguage('en')
  assert.equal(api.localizedTitle(p), 'rewind')
  p.enTitle = 'Conversation rewind'
  assert.equal(api.localizedTitle(p), p.enTitle)
})

test('Messages preserve unknown diagnostics, variable order and literal placeholders', () => {
  const api = load(store('en'))
  assert.equal(api.tr('{0} {1}', '{1} {0}', '$&', '{0}'), '{0} $&')
  assert.equal(api.message('D:/文件/已连接'), 'D:/文件/已连接')
  assert.equal(api.message('正在自动连接'), 'Connecting automatically')
  assert.match(api.pluginReason({ reason: '原生兼容当前 DSH 0.4.1，无需任何干预。' }), /Compatible with DSH 0\.4\.1/)
  assert.match(api.pluginReason({ issueKind: 'pending-deps', missingServices: ['test'] }), /test/)
})

test('The two strings in each translated UI label use matching interpolation slots', () => {
  const pairs = [...client.matchAll(/\btr\(("(?:\\.|[^"\\])*"), ("(?:\\.|[^"\\])*")/g)]
  assert.ok(pairs.length > 500)
  const slots = str => (JSON.parse(str).match(/\{\d+\}/g) || []).sort()
  for (const [, zh, en] of pairs) {
    assert.deepEqual(slots(zh), slots(en), zh)
    assert.doesNotMatch(JSON.parse(en), /[\u3040-\u30ff\u3400-\u9fff]/)
  }
})
