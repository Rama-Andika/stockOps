import 'dotenv/config'
import { startFileLogging } from './file-destination'

/**
 * The only module the rest of the server imports a logger from. Importing it also starts the
 * daily log file when LOG_TO_FILE=1, so no caller has to remember to do that. `dotenv/config` is
 * here for the same reason it is in src/server/env.ts: LOG_* values in a local .env must be in the
 * environment before the file logging reads them.
 */
export { createLogger, type Logger } from './logger-core'

startFileLogging()
