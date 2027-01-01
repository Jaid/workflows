import * as fs from 'node:fs'
import {runInNewContext} from 'node:vm'
import {readInputs} from '../actions.ts'

// Split literal argv without interpreting variables, pipes or command substitutions.
export function splitArgs(text = '') {
  const args: string[] = []
  let word = '', quote = '', started = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\\' && quote !== "'") {
      if (++i === text.length) throw new Error('Dangling escape in Docker arguments.')
      word += text[i]
    } else if (quote) {
      if (char === quote) quote = ''
      else word += char
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/\s/.test(char)) {
      if (started) args.push(word)
      word = ''
      started = false
      continue
    } else {
      word += char
    }
    started = true
  }
  if (quote) throw new Error('Unterminated quote in Docker arguments.')
  if (started) args.push(word)
  return args
}

// Assertions need complete streams, so endless or excessive output is an error instead of being cut silently.
export async function capture(command: string[], outputLimit = 50_000_000) {
  const child = Bun.spawn(command, {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', maxBuffer: outputLimit, killSignal: 'SIGKILL'})
  const [out, err, exitCode] = await Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).bytes(), child.exited])
  if (Math.max(out.length, err.length) > outputLimit) throw new Error(`The container wrote more than ${outputLimit} bytes to one output stream.`)
  if (child.signalCode) throw new Error(`Docker terminated with ${child.signalCode}.`)
  const [stdout, stderr] = [out, err].map(bytes => new TextDecoder().decode(bytes).replace(/\r?\n$/, ''))
  return {stdout, stderr, exitCode, failed: exitCode !== 0, all: [stdout, stderr].filter(Boolean).join('\n'), command: command.join(' '), cwd: process.cwd()}
}

export function failureReport(expression: string, {command, exitCode, stdout, stderr}: Awaited<ReturnType<typeof capture>>, excerptLength = 10_000) {
  const excerpts = Object.entries({stdout, stderr}).filter(([, text]) => text).map(([name, text]) => {
    const scope = text.length > excerptLength ? ` (last ${excerptLength} of ${text.length} characters)` : ''
    return `${name}${scope}:\n${text.slice(-excerptLength)}`
  })
  return [`Docker test failed (${expression}) with exit code ${exitCode}.`, `$ ${command}`, ...excerpts].join('\n')
}

export async function testImage(inputs: Record<string, string>) {
  const result = await capture(['docker', 'run', '--rm', '--pull=never', ...splitArgs(inputs.dockerRunArgs), '--platform', inputs.arch, inputs.imageIdentifier, ...splitArgs(inputs.appArgs)])
  const {stdout, stderr, exitCode} = result
  const readJson = (file: string) => Bun.file(file).json()
  const readJsonSync = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))
  const files = {...fs, pathExists: (file: string) => fs.promises.access(file).then(() => true, () => false), pathExistsSync: fs.existsSync, readJson, readJSON: readJson, readJsonSync, readJSONSync: readJsonSync}
  const expression = inputs.test || inputs.testEval || 'status === 0'
  const passed = await runInNewContext(expression, {result, executionResult: result, inputs, stdout, stderr, status: exitCode, fs: files}, {timeout: 60_000})
  if (!passed) throw new Error(failureReport(expression, result))
}

if (import.meta.main) await testImage({...readInputs<Record<string, string>>(), imageIdentifier: process.env.IMAGE_IDENTIFIER!})
