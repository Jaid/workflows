import {readInputs, setOutputs} from '../../src/actions.ts'

type Options = {
  title?: string, baseTags?: string, additionalTags?: string, versionTag?: string, versionTagSemverPrefix?: string, versionTagPrefix?: string,
  addVersionTag?: boolean, addShaTags?: boolean, addScheduleTags?: boolean, flavorLatest?: string, flavorPrefix?: string, flavorSuffix?: string, flavorConnectionString?: string,
}

// Pass otherSha if the image was not built from the event commit.
export function tagRules(options: Options, imageName: string, id: string, matrixFlavor?: string, otherSha?: string) {
  const tags = [options.baseTags ?? 'type=ref,event=branch', options.additionalTags]
  if (options.versionTag) {
    const semver = /(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(options.versionTag)
    const version = (options.versionTagSemverPrefix && semver ? `${options.versionTagSemverPrefix}${semver[1]}` : options.versionTag).replaceAll('+', '-')
    if (!/^[\w][\w.-]{0,127}$/.test(version)) throw new Error(`Invalid version tag: ${version}`)
    tags.push(`type=raw,value=${version}`)
  }
  if (options.addVersionTag) tags.push(`type=semver,pattern=${options.versionTagPrefix ?? ''}{{version}}`)
  if (options.addShaTags) tags.push(otherSha ? `type=raw,prefix=sha-,value=${otherSha},priority=100` : 'type=sha,format=long')
  if (options.addScheduleTags) tags.push('type=schedule,pattern=nightly', "type=schedule,pattern={{date 'YYYYMMDD'}}")
  const suffix = matrixFlavor || options.flavorSuffix
  const join = options.flavorConnectionString ?? '-'
  const flavor = [`latest=${options.flavorLatest || 'auto'}`]
  if (options.flavorPrefix) flavor.push(`prefix=${options.flavorPrefix}${join},onlatest=true`)
  if (suffix) flavor.push(`suffix=${join}${suffix},onlatest=true`)
  // metadata-action resolves these rules from the event, whose branch and commit do not describe an image built from another source.
  const rules = tags.flatMap(value => (value ?? '').split('\n')).map(line => line.trim()).filter(Boolean)
    .map(line => otherSha && /(?:^|,)[\s"]*type\s*=\s*(?:ref|edge|sha)\b/i.test(line) ? `${line},enable=false` : line)
  if (!rules.length) throw new Error('No Docker tag rules given.')
  return {tags: rules.join('\n'), flavor: flavor.join('\n'), title: options.title || (id && id !== 'default' ? `${imageName} (${id})` : imageName)}
}

if (import.meta.main) {
  const {options, imageName, id, flavorSuffix, sourceSha} = readInputs<Record<string, string>>()
  setOutputs(tagRules(JSON.parse(options || '{}'), imageName, id, flavorSuffix, sourceSha === process.env.GITHUB_SHA ? undefined : sourceSha))
}
