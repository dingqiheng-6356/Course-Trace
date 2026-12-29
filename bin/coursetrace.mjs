#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { ROOT } from '../lib/config.js'

const dataDir = process.env.COURSETRACE_DATA_DIR || join(ROOT, 'data')
const fatalLog = (error) => {
  try { appendFileSync(join(dataDir, 'startup-error.log'), `[${new Date().toISOString()}] ${error?.stack || error}\n`, 'utf8') } catch { /* ignore */ }
}
process.on('uncaughtException', fatalLog)
process.on('unhandledRejection', fatalLog)

const daemon = new CourseTraceDaemon()
daemon.start().catch((error) => {
  fatalLog(error)
  process.exit(1)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { daemon.stop({ exit: true }).catch(() => process.exit(0)) })
}
