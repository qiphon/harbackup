import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('resolves the HarmonyOS launcher label from the default app resources', () => {
  const read = path => JSON.parse(readFileSync('harmony/AppScope/' + path, 'utf8'))
  const { app } = read('app.json5')
  expect(app.label).toMatch(/^\$string:[0-9a-zA-Z_.]+$/)
  const { string } = read('resources/base/element/string.json')
  const name = app.label.slice('$string:'.length)
  expect(string.find(entry => entry.name === name)?.value).toBe('AutoBackup')
})

it('resolves the HarmonyOS entry ability start window resources', () => {
  const entry = 'harmony/entry/src/main/'
  const { module } = JSON.parse(readFileSync(entry + 'module.json5', 'utf8'))
  const ability = module.abilities.find(item => item.name === module.mainElement)
  const { app } = JSON.parse(readFileSync('harmony/AppScope/app.json5', 'utf8'))
  expect(ability.startWindowIcon).toBe(app.icon)
  expect(app.icon).toMatch(/^\$media:[a-zA-Z0-9_]+$/)
  const iconName = app.icon.slice('$media:'.length)
  const png = readFileSync('harmony/AppScope/resources/base/media/' + iconName + '.png')
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')

  expect(ability.startWindowBackground).toMatch(/^\$color:[a-zA-Z0-9_]+$/)
  const name = ability.startWindowBackground.slice('$color:'.length)
  const { color } = JSON.parse(readFileSync(entry + 'resources/base/element/color.json', 'utf8'))
  expect(color.find(item => item.name === name)?.value).toMatch(/^#[0-9a-f]{6}$/i)
})
