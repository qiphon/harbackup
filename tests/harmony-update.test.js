import { it, expect, vi } from 'vitest'
import { createUpdates } from '../harmony/update.mjs'

const name = 'AutoBackup-HarmonyOS-unsigned'
const digest = 'sha256:' + 'f'.repeat(64)
const head_sha = 'a'.repeat(40)
const run = { id: 200, path: '.github/workflows/harmony.yml', run_number: 12, head_branch: 'release-1.9.0',
  head_sha, event: 'push', status: 'completed', conclusion: 'success' }
const artifact = { id: 322, name, digest, expired: false, size_in_bytes: 4096,
  workflow_run: { id: 200, head_sha, repository_id: 1498044710, head_repository_id: 1498044710 } }
const release = { tag_name: 'v1.10.0', target_commitish: 'main', draft: false, prerelease: false,
  assets: [{ name: name + '.hap', state: 'uploaded', digest, size: 2345,
    browser_download_url: 'https://github.com/qiphon/harbackup/releases/download/v1.10.0/' + name + '.hap' }] }

function setup(options = {}) {
  const { actions = [run], files = [artifact], latest = release, number = 10, status = 200 } = options
  const values = { runs: { workflow_runs: actions }, artifacts: { artifacts: files }, release: latest }
  const native = vi.fn(async (action, args) => {
    if (action === 'updateVersion') return { version: '1.9.0', number }
    if (action === 'updateQuery') return { status, body: JSON.stringify(values[args.mode]) }
    if (action === 'saveUpdate') return true
    throw Error('unexpected operation')
  })
  return { native, ...createUpdates(native) }
}

it('does not download automatically or allow arbitrary download URLs and stale selections', async () => {
  const { info, check, save, native } = setup()
  expect(await info()).toMatchObject({ supported: true, downloadOnly: true, actionsChannel: true, number: '10' })
  const item = await check(false)
  expect(item).toEqual({ tag: 'v1.10.0', build: 'release-v1.10.0', size: 2345, name: name + '.hap', downloadOnly: true })
  await expect(save('https://example.org/bad.hap')).rejects.toBeTruthy()
  const next = await check(true)
  await expect(save(item.build)).rejects.toBeTruthy()
  expect(native.mock.calls.some(([action]) => action === 'saveUpdate')).toBe(false)
  expect(await save(next.build)).toContain('未执行安装')
  expect(native).toHaveBeenLastCalledWith('saveUpdate', {
    url: 'https://nightly.link/qiphon/harbackup/actions/artifacts/322.zip', name: name + '.zip',
    size: 4096, checksum: 'f'.repeat(64)
  })
})

it('checks Actions on the installed release branch and stable releases on the tagged version branch', async () => {
  const { info,check } = setup({ latest: { ...release, target_commitish: 'release-1.10.0' } })
  expect((await info()).actionsBranch).toBe('release-1.9.0')
  expect((await check()).tag).toBe('v1.10.0')
  expect(await setup({latest:{...release,target_commitish:'release-1.9.0'}}).check()).toBeNull()
  for(const head_branch of ['main','release-1.10.0','release-1.9.0-test']) {
    expect(await setup({actions:[{...run,head_branch}]}).check(true)).toBeNull()
    expect(await setup({files:[{...artifact,workflow_run:{...artifact.workflow_run,head_branch}}]}).check(true)).toBeNull()
  }
})

it('accepts a stable newer main release with a pinned URL and digest and handles picker cancellation', async () => {
  for (const bad of [
    { target_commitish: 'other' }, { prerelease: true }, { draft: true }, { tag_name: 'v1.9.0' },
    { assets: [{ ...release.assets[0], digest: undefined }] },
    { assets: [{ ...release.assets[0], browser_download_url: 'https://example.org/other.hap' }] }
  ]) expect(await setup({ latest: { ...release, ...bad } }).check()).toBeNull()
  expect(await setup({ status: 404 }).check()).toBeNull()
  await expect(setup({ status: 403 }).check()).rejects.toContain('受限')
  const { native, check, save } = setup()
  const choice = await check()
  native.mockResolvedValueOnce(false)
  expect(await save(choice.build)).toBe('已取消保存。')
  expect(native).toHaveBeenLastCalledWith('saveUpdate', expect.objectContaining({
    url: release.assets[0].browser_download_url, checksum: 'f'.repeat(64)
  }))
})

it('rejects fork, mismatched origin, PR, failed build, expired artifact and invalid SHA-256', async () => {
  for (const invalidRun of [
    { path: '.github/workflows/ci.yml' }, { head_branch: 'other' }, { event: 'pull_request' },
    { head_sha: '0'.repeat(40) }, { run_number: 10 }, { conclusion: 'failure' }
  ]) expect(await setup({ actions: [{ ...run, ...invalidRun }] }).check(true)).toBeNull()
  for (const bad of [
    { id: 0 }, { name: 'other' }, { expired: true }, { digest: 'sha256:00' }, { size_in_bytes: 2 ** 30 },
    { workflow_run: { ...artifact.workflow_run, head_repository_id: 123 } }
  ]) expect(await setup({ files: [{ ...artifact, ...bad }] }).check(true)).toBeNull()
  const { check, native, save } = setup()
  const selected = await check(true)
  native.mockRejectedValueOnce(Error('digest'))
  await expect(save(selected.build)).rejects.toContain('校验')
})

it('shows the native verification failure when the bridge rejects a download', async()=>{
  const {check,save,native}=setup()
  const choice=await check()
  native.mockRejectedValueOnce(Error('bridge'))
    .mockResolvedValueOnce({phase:'failed',message:'升级包校验失败，请重新下载。'})
  await expect(save(choice.build)).rejects.toBe('升级包校验失败，请重新下载。')
})
