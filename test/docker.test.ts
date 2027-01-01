import {expect, test} from 'bun:test'
import {tagRules} from '../actions/dockerMetadata/rules.ts'
import {buildConfig} from '../src/docker/build.ts'
import {makeMatrix} from '../src/docker/matrix.ts'
import {registries} from '../src/docker/registry.ts'
import {capture, failureReport, splitArgs} from '../src/docker/testImage.ts'

test('the builder matrix keeps existing flavor tags and evaluates build arguments in order', () => {
  const entries = makeMatrix({
    bases: 'latest, lts;debian', platform: 'linux/amd64\nlinux/arm64/v8',
    additionEvals: "image: Object.create({lts: 'ubuntu:latest', debian: 'debian:stable-slim'})[base] ?? 'ubuntu:rolling'\nfamily: image.split(':')[0]",
    flavorEval: "[base === 'latest' ? null : base, platformShortcuts[platform]].filter(Boolean).join('-')",
  })
  expect(entries.map(entry => entry.id)).toEqual(['default', 'arm8', 'lts', 'lts-arm8', 'debian', 'debian-arm8'])
  expect(entries.at(-1)!.buildArgs).toContain('image=debian:stable-slim\nfamily=debian')
})

test('build arguments omit an absent base or flavor but keep explicit empty additions', () => {
  const [plain, arm] = makeMatrix({platform: 'linux/amd64 linux/arm64', additionEvals: "builderFlavor: platform === 'linux/arm64' ? '-arm8' : ''"}).map(entry => entry.buildArgs.split('\n'))
  expect(plain).toContain('builderFlavor=')
  expect(plain.filter(line => /^(base|flavor)=/.test(line))).toEqual([])
  expect(arm.filter(line => /^(base|flavor)=/.test(line))).toEqual(['flavor=arm8'])
  expect(makeMatrix({bases: 'debian'})[0].buildArgs).toStartWith('base=debian\n')
})

test('platforms with a hosted runner are native and ambiguous flavors cannot publish over one another', () => {
  const entries = makeMatrix({platform: 'linux/amd64 linux/arm64 linux/arm/v7', additionEvals: "jobs: isNativeArch ? 8 : 2"})
  expect(entries.map(({id, isNativeArch, buildArgs}) => [id, isNativeArch, buildArgs.split('\n').slice(1, 3)])).toEqual([
    ['default', true, ['isNativeArch=true', 'jobs=8']], ['arm8', true, ['isNativeArch=true', 'jobs=8']], ['arm7', false, ['isNativeArch=false', 'jobs=2']],
  ])
  expect(makeMatrix({platform: 'linux/arm64/v8'})[0]).toMatchObject({id: 'arm8', isNativeArch: true})
  expect(() => makeMatrix({platform: 'linux/arm64,linux/arm64/v8'})).toThrow('Duplicate matrix ID')
  for (const platform of ['linux/amd64 linux/arm64', 'linux/arm64 linux/amd64']) {
    expect(() => makeMatrix({platform, flavorSuffix: 'arm8'})).toThrow('“arm8”')
    const flavors = makeMatrix({platform, flavorSuffix: 'slim'}).map(({id, flavor}) => tagRules({flavorSuffix: 'slim'}, 'builder', id, flavor).flavor)
    expect(new Set(flavors).size).toBe(2)
  }
  expect(makeMatrix({bases: '  ', platform: ''})[0]).toMatchObject({id: 'default', platform: 'linux/amd64', isNativeArch: true})
})

test('a flavored version release also flavors the automatic latest tag', () => {
  const rules = tagRules({addVersionTag: true, addShaTags: true, versionTag: 'v1.2.3-rc.1', versionTagSemverPrefix: 'release-', flavorPrefix: 'ci'}, 'builder', 'arm8', 'arm8')
  expect(rules.tags.split('\n')).toEqual(['type=ref,event=branch', 'type=raw,value=release-1.2.3-rc.1', 'type=semver,pattern={{version}}', 'type=sha,format=long'])
  expect(rules.flavor.split('\n')).toContain('suffix=-arm8,onlatest=true')
  expect(rules.title).toBe('builder (arm8)')
})

test('an image built from another commit than the event keeps only the tags that describe it', () => {
  const options = {baseTags: 'type=ref,event=branch\n"type=edge",branch=main\ntype=sha', additionalTags: 'stable\ntype=raw,value=type-ref', versionTag: 'v1.2.3', addShaTags: true}
  const sha = '0123456789abcdef0123456789abcdef01234567'
  expect(tagRules(options, 'builder', 'default', '', sha).tags.split('\n')).toEqual([
    'type=ref,event=branch,enable=false', '"type=edge",branch=main,enable=false', 'type=sha,enable=false',
    'stable', 'type=raw,value=type-ref', 'type=raw,value=v1.2.3', `type=raw,prefix=sha-,value=${sha},priority=100`,
  ])
  for (const same of [undefined, '']) expect(tagRules(options, 'builder', 'default', '', same).tags).not.toContain('enable=false')
})

test('new refs read the default branch’s build cache but write only their own', () => {
  const env = {GITHUB_REPOSITORY: 'Jaid/docker-runner', GITHUB_WORKFLOW: 'Docker', GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1', RUNNER_TEMP: '/tmp', DEFAULT_BRANCH: 'main'}
  const caches = (ref: string, inputs: Record<string, string> = {}, extra = {}) => {
    const {cacheFrom, cacheTo} = buildConfig({arch: 'linux/arm64', id: 'arm8', tag: 'ci', ...inputs}, {...env, GITHUB_REF_NAME: ref, ...extra})
    return {from: cacheFrom.split('\n'), to: cacheTo}
  }
  const scope = (ref: string) => `type=gha,scope=Jaid_docker-runner_Docker_${ref}_arm8_linux_arm64`
  expect(caches('main')).toEqual({from: [scope('main')], to: `${scope('main')},mode=max`})
  for (const [ref, name] of [['12/merge', '12_merge'], ['v1.0.1', 'v1.0.1']]) expect(caches(ref)).toEqual({from: [scope(name), scope('main')], to: `${scope(name)},mode=max`})
  expect(caches('dev', {}, {DEFAULT_BRANCH: ''}).from).toEqual([scope('dev')])
  expect(caches('dev', {cacheKey: 'shared'}).from).toEqual(['type=gha,scope=shared'])
  expect(caches('dev', {cacheFrom: 'type=registry,ref=x'}).from).toEqual(['type=registry,ref=x'])
})

test('registry targets retain the GHCR path and opt in to the configured Hub namespace', () => {
  const options = {githubRegistry: 'ghcr.io', dockerHubRegistry: 'docker.io', dockerHubUser: 'jaidchen'}
  const ghcr = 'ghcr.io/jaid/docker-runner/runner'
  expect(registries(options, 'Jaid/docker-runner', 'runner', false).images).toEqual([ghcr])
  expect(registries(options, 'Jaid/docker-runner', 'runner', true).images).toEqual([ghcr, 'docker.io/jaidchen/runner'])
})

test('Docker command arguments preserve empty and quoted words without shell expansion', () => {
  expect(splitArgs(`bash -c 'echo "$HOME"' "" one\\ two a"b c"`)).toEqual(['bash', '-c', 'echo "$HOME"', '', 'one two', 'ab c'])
  expect(() => splitArgs(`'unterminated`)).toThrow('Unterminated')
})

test('captured Docker output is complete or rejected and a failure quotes each stream once', async () => {
  const script = (code: string) => [process.execPath, '-e', code]
  const result = await capture(script("console.log('a'.repeat(30_000) + 'end'); console.error('reason'); process.exitCode = 3"))
  expect(result).toMatchObject({stderr: 'reason', exitCode: 3, failed: true})
  expect(result.stdout).toHaveLength(30_003)
  const report = failureReport('status === 0', result, 100)
  expect(report).toContain('stdout (last 100 of 30003 characters):\n' + 'a'.repeat(97) + 'end\nstderr:\nreason')
  expect(report.split('\nreason')).toHaveLength(2)
  await expect(capture(script("for (;;) await Bun.write(Bun.stdout, 'x'.repeat(100_000))"), 1_000_000)).rejects.toThrow('more than 1000000 bytes')
}, 30_000)
