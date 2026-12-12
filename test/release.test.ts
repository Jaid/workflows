import {expect, test} from 'bun:test'
import {mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {bumpVersion, prepareRelease} from '../src/release.ts'

test('leap bumps minor for breaking changes on 0.x and major otherwise', () => {
  for (const [from, to] of [['0.0.0', '0.1.0'], ['v0.9.4', '0.10.0'], ['1.0.0', '2.0.0'], ['v12.9.4', '13.0.0'], ['0.2.0-beta.2', '0.2.0'], ['1.0.0-rc.1', '1.0.0']]) {
    expect(bumpVersion(from, 'leap')).toBe(to)
  }
  expect(bumpVersion('0.2.0', 'patch')).toBe('0.2.1')
  expect(bumpVersion('0.2.0', 'major')).toBe('1.0.0')
  expect(() => bumpVersion('latest', 'leap')).toThrow('Invalid release version')
})

test('release tags contain the updated manifest, resume on retry and reject a stale branch', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'workflows-release-'))
  const origin = path.join(temp, 'origin.git'), project = path.join(temp, 'project')
  const git = async (...args: string[]) => (await Bun.$`git -C ${project} ${args}`.text()).trim()
  const inputs = {bumpAmount: 'leap', updateFiles: true, releaseBranch: 'main', makeLatest: 'true', releaseTitle: '{{repo.slug}} {{newTag}}', releaseBody: '{{#if oldTag}}{{oldTag}} → {{newTag}}{{else}}initial{{/if}}'}
  const release = () => prepareRelease(inputs, project, 'Jaid/fixture', 'https://github.com')
  try {
    await Bun.$`git init -q --bare -b main ${origin}`
    await Bun.$`git init -q -b main ${project}`
    await git('config', 'user.name', 'Fixture')
    await git('config', 'user.email', 'fixture@example.org')
    await git('config', 'commit.gpgsign', 'false')
    await git('config', 'core.autocrlf', 'false')
    await git('remote', 'add', 'origin', origin)
    await Bun.write(path.join(project, 'package.json'), '{\n\t"version": "0.2.0"\n}\n')
    await git('add', 'package.json')
    await git('commit', '-qm', 'First release')
    await git('push', '-q', 'origin', 'main')
    const source = await git('rev-parse', 'HEAD')
    const first = await release()
    expect(first).toMatchObject({oldTag: '', newTag: 'v0.3.0', newSemver: '0.3.0', releaseBody: 'initial'})
    expect(await Bun.$`git --git-dir ${origin} show v0.3.0:package.json`.text()).toBe('{\n\t"version": "0.3.0"\n}\n')
    expect(await git('rev-parse', 'origin/main')).toBe(await git('rev-parse', 'v0.3.0'))
    await git('checkout', '-q', '--detach', source)
    expect(await release()).toEqual(first)
    await git('checkout', '-q', 'main')
    inputs.bumpAmount = 'patch'
    await git('commit', '-q', '--allow-empty', '-m', 'Feature #minor')
    await git('push', '-q', 'origin', 'main')
    expect(await release()).toMatchObject({oldTag: 'v0.3.0', newTag: 'v0.4.0', releaseTitle: 'Jaid/fixture v0.4.0'})
    await git('commit', '-q', '--allow-empty', '-m', 'Breaking change #leap #patch')
    await git('push', '-q', 'origin', 'main')
    expect(await release()).toMatchObject({oldTag: 'v0.4.0', newTag: 'v0.5.0'})
    await git('commit', '-q', '--allow-empty', '-m', 'No release #none')
    await git('push', '-q', 'origin', 'main')
    expect(await release()).toBeUndefined()
    await git('checkout', '-q', '--detach', source)
    await expect(release()).rejects.toThrow('branch moved')
  } finally {
    await rm(temp, {recursive: true, force: true})
  }
}, 30_000)
