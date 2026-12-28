import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('locale metadata uses the product name C盘监控', () => {
  const zh = JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(ROOT, 'locale', 'en.json'), 'utf8'))
  assert.equal(zh.meta.title, 'C盘监控')
  assert.match(zh.meta.description, /C 盘容量/)
  assert.equal(en.meta.title, 'C: Drive Monitor')
  assert.ok(en.meta.description.length > 20)
})

test('the browser entry registers the visible sidebar label as C盘监控', () => {
  const source = readFileSync(join(ROOT, 'src', 'client', 'index.js'), 'utf8')
  let definition
  const window = { __ModuleLoader__: { load(value) { definition = value } } }

  // The real factory only builds component functions here; rendering is not needed
  // to inspect the slot registration that supplies the visible entry label.
  new Function('window', source)(window)
  assert.equal(definition.id, 'c-drive-monitor')
  const reactStub = {
    createElement() {}, useState() {}, useEffect() {}, useRef() {}, useMemo() {}, Component: class {},
  }
  const plugin = definition.factory(id => {
    assert.equal(id, 'react')
    return reactStub
  })
  assert.equal(plugin.name, 'c-drive-monitor')

  const registrations = []
  const cleanups = []
  plugin.apply({
    effect(setup) {
      const cleanup = setup()
      cleanups.push(typeof cleanup === 'function' ? cleanup : () => {})
    },
    slots: {
      register(options) {
        registrations.push(options)
        return () => {}
      },
    },
  })

  const main = registrations.find(item => item.name === 'main')
  const sidebar = registrations.find(item => item.name === 'sidebar.panellist')
  assert.equal(main.key, 'c-drive-monitor')
  assert.equal(sidebar.label(), 'C盘监控')
  assert.doesNotMatch(source, /C 盘空间监视|C盘监视|label: \(\) => 'C 盘空间'/)
  for (const cleanup of cleanups.reverse()) cleanup()
})

test('overview places the previous-sample delta under the today baseline note without direction wording', () => {
  const source = readFileSync(join(ROOT, 'src', 'client', 'index.js'), 'utf8')
  assert.match(source, /h\('small', null, todayNote\),\s*h\('small', \{ className: 'cdm-mini-compare' \},\s*'较上次采样 ',\s*h\('b'/)
  assert.doesNotMatch(source, /cdm-hero-previous|已用空间减少|已用空间增加'/)
})

test('panel registration has an error boundary and refreshes a reused hot-update stylesheet', () => {
  const source = readFileSync(join(ROOT, 'src', 'client', 'index.js'), 'utf8')
  assert.match(source, /class PanelBoundary extends React\.Component/)
  assert.match(source, /static getDerivedStateFromError\(error\)/)
  assert.match(source, /h\(PanelBoundary, null, h\(App\)\)/)
  assert.match(source, /if \(style\.textContent !== CSS\) style\.textContent = CSS/)
})
