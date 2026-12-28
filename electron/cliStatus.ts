import fs from 'fs'

/** Names a file the caller wants the exit code in (cli/wzconvert.cs, mcp/src/hwp.ts). */
export const STATUS_ENV = 'WZ_READER_STATUS'

interface Output { write(chunk: string, done: () => void): unknown }

/**
 * Tell whoever started this converter how it went, before the process is gone.
 *
 * The app disappears quickly on an idle computer, but with every core busy it
 * took 5 to 15 s more after its work was done — measured the same for
 * `app.exit`, an immediate exit and TerminateProcess, at any priority, so it is
 * Windows taking Chromium's threads down and nothing here can shorten it. The
 * caller need not sit it out: the code is written once all output has gone
 * out, and the caller goes on. Without the file it waits for the process.
 */
export async function reportExit(
  code: number, env: NodeJS.ProcessEnv = process.env, outputs: Output[] = [process.stdout, process.stderr], flushMs = 2000,
): Promise<void> {
  const file = env[STATUS_ENV]
  if (!file) return
  const flushed = Promise.all(outputs.map(o => new Promise<void>(resolve => { o.write('', () => resolve()) })))
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([flushed, new Promise(resolve => { timer = setTimeout(resolve, flushMs) })])
    // Renamed into place, so it is never seen half written.
    await fs.promises.writeFile(`${file}.tmp`, String(code))
    await fs.promises.rename(`${file}.tmp`, file)
  } catch { /* the caller waits for the process instead */ } finally {
    clearTimeout(timer)
  }
}
