import {expect, test} from 'bun:test'
import {chmod, mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {bumpVersion, prepareRelease} from '../src/release.ts'

async function createProject(temp: string, version: string) {
  const origin = path.join(temp, 'origin.git'), project = path.join(temp, 'project')
  const git = async (...args: string[]) => (await Bun.$`git -C ${project} ${args}`.text()).trim()
  await Bun.$`git init -q --bare -b main ${origin}`
  await Bun.$`git init -q -b main ${project}`
  await git('config', 'user.name', 'Fixture')
  await git('config', 'user.email', 'fixture@example.org')
  await git('config', 'commit.gpgsign', 'false')
  await git('config', 'core.autocrlf', 'false')
  await git('config', 'core.hooksPath', path.join(temp, 'hooks'))
  await git('remote', 'add', 'origin', origin)
  await Bun.write(path.join(project, 'package.json'), `{\n\t"version": "${version}"\n}\n`)
  await git('add', 'package.json')
  await git('commit', '-qm', 'First release #patch')
  await git('push', '-q', 'origin', 'main')
  return {origin, project, git}
}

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
  const inputs = {bumpAmount: 'leap', updateFiles: true, releaseBranch: 'main', makeLatest: 'true', releaseTitle: '{{repo.slug}} {{newTag}}', releaseBody: '{{#if oldTag}}{{oldTag}} → {{newTag}}{{else}}initial{{/if}}'}
  try {
    const {origin, project, git} = await createProject(temp, '0.2.0')
    const release = () => prepareRelease(inputs, project, 'Jaid/fixture', 'https://github.com')
    const source = await git('rev-parse', 'HEAD')
    const first = await release()
    expect(first).toMatchObject({oldTag: '', newTag: 'v0.3.0', newSemver: '0.3.0', releaseBody: 'initial'})
    expect(await Bun.$`git --git-dir ${origin} show v0.3.0:package.json`.text()).toBe('{\n\t"version": "0.3.0"\n}\n')
    expect(await git('rev-parse', 'origin/main')).toBe(await git('rev-parse', 'v0.3.0'))
    await git('checkout', '-q', '--detach', source)
    expect(await release()).toEqual(first)
    await git('checkout', '-q', 'main')
    await git('commit', '-q', '--allow-empty', '-m', 'Feature #minor', '-m', 'Breaking change #major #leap')
    await git('push', '-q', 'origin', 'main')
    inputs.bumpAmount = 'none'
    expect(await release()).toBeUndefined()
    inputs.bumpAmount = 'patch'
    expect(await release()).toMatchObject({oldTag: 'v0.3.0', newTag: 'v0.3.1', releaseTitle: 'Jaid/fixture v0.3.1'})
    await git('commit', '-q', '--allow-empty', '-m', 'No release #none')
    await git('push', '-q', 'origin', 'main')
    inputs.bumpAmount = 'minor'
    expect(await release()).toMatchObject({oldTag: 'v0.3.1', newTag: 'v0.4.0'})
    await git('checkout', '-q', '--detach', source)
    await expect(release()).rejects.toThrow('branch moved')
  } finally {
    await rm(temp, {recursive: true, force: true})
  }
}, 30_000)

test('a branch rewound after the tip check rejects both the release commit and its tag', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'workflows-rewind-'))
  try {
    const {origin, project, git} = await createProject(temp, '1.2.3')
    const parent = await git('rev-parse', 'HEAD')
    await git('commit', '-q', '--allow-empty', '-m', 'Removed while releasing')
    await git('push', '-q', 'origin', 'main')
    // The version commit is created between the check and the push.
    const hook = path.join(temp, 'hooks/post-commit')
    await Bun.write(hook, `#!/bin/sh\nunset $(git rev-parse --local-env-vars)\ngit --git-dir '${origin.replaceAll('\\', '/')}' update-ref refs/heads/main ${parent}\n`)
    await chmod(hook, 0o755)
    const inputs = {bumpAmount: 'minor', updateFiles: true, releaseBranch: 'main', makeLatest: 'true', releaseTitle: '', releaseBody: ''}
    await expect(prepareRelease(inputs, project, 'Jaid/fixture', 'https://github.com')).rejects.toThrow()
    expect(await Bun.$`git --git-dir ${origin} for-each-ref ${'--format=%(refname) %(objectname)'}`.text()).toBe(`refs/heads/main ${parent}\n`)
  } finally {
    await rm(temp, {recursive: true, force: true})
  }
}, 30_000)
