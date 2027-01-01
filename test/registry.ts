import assert from 'node:assert/strict'
import {publishImage} from '../src/docker/publish.ts'

// Publish the outputs of a real buildDocker job. The expected digest comes from the archive itself, not from those outputs.
const archive = process.env.IMAGE_PATH!, temp = process.env.RUNNER_TEMP!
const image = `${process.env.REGISTRY}/fixture`
const names = process.env.TAG_NAMES!.split('\n')
const meta = JSON.parse(process.env.BUILD_META!)
const [entry] = await Bun.$`tar -xOf ${archive} manifest.json`.json()
const sha256 = (data: ArrayBuffer) => `sha256:${Bun.CryptoHasher.hash('sha256', data, 'hex')}`
const expected = sha256(await Bun.$`tar -xOf ${archive} ${entry.Config}`.arrayBuffer())
const inspect = (name: string) => Bun.$`skopeo inspect --raw ${`docker://${image}:${name}`}`.quiet().nothrow()
assert.deepEqual(names, ['ci', 'alias'])
assert.equal(meta['containerimage.config.digest'], expected)

// An archive from another build must be refused before anything reaches the registry.
await assert.rejects(publishImage(archive, [image], names, {...meta, 'containerimage.config.digest': sha256(new ArrayBuffer())}, temp), /does not match the build/)
for (const name of names) assert.notEqual((await inspect(name)).exitCode, 0)

const published = await publishImage(archive, [image], names, meta, temp)
assert.equal(published.imageId, expected)
for (const name of names) {
  const raw = (await inspect(name)).stdout
  assert.equal(sha256(Uint8Array.from(raw).buffer), published.digest)
  assert.equal(JSON.parse(raw.toString()).config.digest, expected)
}
