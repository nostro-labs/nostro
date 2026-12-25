import { createWriteStream } from 'node:fs'
import { access, rename, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { dumpTenant } from '@nostro-labs/nostro'
import { COMMON, database, flag, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { CliError } from '../errors.js'
import { write } from '../io.js'
import { assertCurrent, openStore } from '../store.js'

export const dumpCommand: Command = {
  name: 'dump',
  summary: 'Dump a tenant\'s books to streaming NDJSON',
  usage: '--tenant <id> [--output <file>] [options]',
  help: `Writes one tenant's records as NDJSON (header, one record per line, footer with SHA-256).
Stop all writers before dumping; fails if the tenant's event log changes mid-dump.
API keys are never dumped.

Options:
  --output <file>      Write NDJSON to this file instead of stdout (created readable by you only)
  --force              Replace --output if it exists
${COMMON_HELP}`,
  options: { ...COMMON, output: { type: 'string' }, force: { type: 'boolean' } },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const output = string(args, 'output')
    const opened = await openStore(database(args, io), io, { create: false }, args)
    try {
      await assertCurrent(opened)
      const target = output === undefined ? null : resolve(io.cwd, output)
      if (target !== null && !flag(args, 'force') && (await exists(target))) {
        throw new CliError(`${output} exists; pass --force to overwrite it.`)
      }
      // Written beside the target and renamed at the end: no half-written dump,
      // and a symlink at the target is replaced rather than written through.
      const temp = target === null ? null : `${target}.${process.pid}.partial`
      const stream = temp === null ? null : createWriteStream(temp, { flags: 'wx', mode: 0o600, encoding: 'utf8' })
      try {
        for await (const line of dumpTenant({ store: opened.store, tenantId })) {
          if (stream !== null) {
            if (!stream.write(line)) {
              await new Promise<void>((r) => stream.once('drain', r))
            }
          } else {
            await write(io.stdout, line)
          }
        }
        if (stream !== null) {
          await new Promise<void>((resolveEnd, rejectEnd) => {
            stream.end(() => resolveEnd())
            stream.on('error', rejectEnd)
          })
          await rename(temp!, target!)
        }
      } catch (err) {
        stream?.destroy()
        if (temp !== null) await rm(temp, { force: true })
        throw err
      }
      return 0
    } finally {
      await opened.store.close()
    }
  },
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
