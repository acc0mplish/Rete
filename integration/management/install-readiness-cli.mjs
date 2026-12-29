import process from 'node:process'
import { createAfterCheck, checkBefore, invalidInput } from './install-phases.mjs'
import { hasDuplicateJsonKeys } from './registry/validation.mjs'

async function readInput(stream) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > 65536) throw new Error('Input too large')
    chunks.push(chunk)
  }
  const source = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  const input = JSON.parse(source)
  if (hasDuplicateJsonKeys(source)) throw new Error('Duplicate input keys')
  return input
}

async function main([phase, ...unexpected]) {
  if (unexpected.length || !['before', 'after'].includes(phase) || process.stdin.isTTY) {
    return invalidInput()
  }
  const input = await readInput(process.stdin)
  if (phase === 'before') return checkBefore(input)
  if (input === null || typeof input !== 'object' || Object.keys(input).length !== 3 ||
      !['targets', 'scopeRevision', 'snapshot'].every(key => Object.hasOwn(input, key))) {
    return invalidInput()
  }
  return createAfterCheck({
    targets: input.targets,
    scopeRevision: input.scopeRevision,
    readScopedSnapshot: () => input.snapshot,
  })()
}

const result = await main(process.argv.slice(2)).catch(invalidInput)
process.stdout.write(JSON.stringify(result) + '\n')
process.exitCode = result.status === 'invalid' ? 2 :
  Number(!(result.status === 'ready' ||
    (result.status === 'checked' && result.items.every(item => item.status === 'ready'))))
