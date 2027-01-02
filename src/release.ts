import path from 'node:path'
import Handlebars from 'handlebars'
import semver from 'semver'
import {readInputs, setOutputs} from './actions.ts'

type ReleaseInputs = {bumpAmount: string, releaseBranch: string, updateFiles: boolean, releaseTitle: string, releaseBody: string, makeLatest: string}
const increments = ['patch', 'minor', 'major', 'leap'] as const
type Increment = typeof increments[number]
const stableTag = /^v?\d+\.\d+\.\d+$/
const runTrailer = 'Workflow-Run'
const identity = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com']

export function bumpVersion(version: string, amount: Increment) {
  const base = semver.parse(version)
  if (!base) throw new Error(`Invalid release version: ${version}`)
  const part = amount === 'leap' ? (base.major === 0 ? 'minor' : 'major') : amount
  return base.inc(part).version
}

async function readManifest(cwd: string) {
  const file = Bun.file(path.join(cwd, 'package.json'))
  if (!await file.exists()) return
  const source = await file.text()
  const pkg = JSON.parse(source) as {version?: unknown}
  if (!Object.hasOwn(pkg, 'version')) return
  if (typeof pkg.version !== 'string') throw new Error('Expected a string version in package.json.')
  return {
    version: pkg.version,
    async update(version: string) {
      pkg.version = version
      const indent = /^[\t ]+(?=")/m.exec(source)?.[0]
      const text = JSON.stringify(pkg, null, indent) + (source.endsWith('\n') ? '\n' : '')
      await Bun.write(file, source.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text)
    },
  }
}

export async function prepareRelease(inputs: ReleaseInputs, cwd: string, repository: string, serverUrl: string, runId: string) {
  const {makeLatest, releaseBranch} = inputs
  const bumpAmount = increments.find(value => value === inputs.bumpAmount)
  if (!bumpAmount) throw new Error(`Unknown bump amount: ${inputs.bumpAmount}`)
  if (!['true', 'false', 'legacy'].includes(makeLatest)) throw new Error(`Invalid makeLatest: ${makeLatest}`)
  const git = async (...args: string[]) => (await Bun.$`git ${args}`.cwd(cwd).text()).trim()
  const branch = `refs/heads/${releaseBranch}`
  await git('check-ref-format', branch)
  const url = `${serverUrl}/${repository}`, run = `${url}/actions/runs/${runId}`
  const tags = (await git('tag', '--list', `--format=%(refname:strip=2) %(contents:trailers:key=${runTrailer},valueonly,separator=%x2C)`)).split('\n')
    .map(line => line.split(' ')).filter(([tag]) => stableTag.test(tag) && semver.valid(tag)).sort(([a], [b]) => semver.rcompare(a, b))
  const [latest, previous] = tags.map(([tag]) => tag)
  // A tag names the run that pushed it. Only a rerun of that run resumes the release; any other run at the same commit is a new request.
  const ownTag = tags.find(([, source]) => source === run)?.[0]
  if (ownTag && ownTag !== latest) throw new Error(`This run already released ${ownTag}, which was followed by ${latest}. Start a fresh run.`)
  const head = await git('rev-parse', 'HEAD')
  if (!ownTag && (await git('ls-remote', '--exit-code', 'origin', branch)).split(/\s/)[0] !== head) throw new Error(`The ${releaseBranch} branch moved. Start a fresh run at its tip.`)
  const oldTag = (ownTag ? previous : latest) ?? ''
  const manifest = !ownTag && inputs.updateFiles ? await readManifest(cwd) : undefined
  // A package published without a tag has a manifest ahead of the latest tag. Bumping the tag would release an older version.
  const current = manifest && (!latest || semver.gt(manifest.version, latest)) ? manifest.version : latest ?? '0.0.0'
  const newTag = ownTag ?? `v${bumpVersion(current, bumpAmount)}`
  const newSemver = newTag.replace(/^v/, '')
  const [owner, name] = repository.split('/')
  const context = {repo: {owner, name, slug: repository, url}, oldTag, newTag}
  const render = (template: string) => Handlebars.compile(template, {noEscape: true})(context)
  const releaseTitle = render(inputs.releaseTitle), releaseBody = render(inputs.releaseBody)
  if (!ownTag) {
    if (manifest && manifest.version !== newSemver) {
      await manifest.update(newSemver)
      await git('add', '--', 'package.json')
      await git(...identity, '-c', 'commit.gpgsign=false', 'commit', '-m', `Update package.json version to ${newSemver}`, '--', 'package.json')
    }
    await git(...identity, 'tag', '--annotate', '--no-sign', '-m', newTag, '-m', `${runTrailer}: ${run}`, newTag)
    // The release commit descends from the checked tip. The lease rejects the push if the branch was moved or rewound since.
    await git('push', '--atomic', `--force-with-lease=${branch}:${head}`, 'origin', `HEAD:${branch}`, `refs/tags/${newTag}`)
  }
  return {oldTag, newTag, newSemver, releaseTitle, releaseBody}
}

if (import.meta.main) {
  const result = await prepareRelease(readInputs(), path.resolve(process.argv[2]), process.env.GITHUB_REPOSITORY!, process.env.GITHUB_SERVER_URL!, process.env.GITHUB_RUN_ID!)
  setOutputs({...result, payload: result})
}
