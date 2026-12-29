import { expect, it } from 'vitest'
import { latestBranch, checkVersion } from '../scripts/release-branch.mjs'
import { version } from '../package.json'

it('selects the newest numeric release ignoring unrelated branches, tags and suffixes', () => {
  const names = ['main','release-1.9.11','release-1.10.0','release-1.10.0-test','release-2.0','release-01.11.0','v3.0.0','work']
  expect(latestBranch(names)).toBe('release-1.10.0')
  expect(latestBranch(['release-2.0.0', ...names])).toBe('release-2.0.0')
  expect(latestBranch(['release-1.0.10','release-1.0.9'])).toBe('release-1.0.10')
  expect(() => latestBranch(['main','work'])).toThrow()
})

it('requires matching Harmony and frontend versions for a release branch build', () => {
  expect(() => checkVersion('release-' + version)).not.toThrow()
  expect(() => checkVersion('main')).toThrow()
  expect(() => checkVersion('release-' + version + '0')).toThrow()
})
