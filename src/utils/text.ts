// truncate / stripAnsi moved to shared/text.ts so the server search index and
// the client renderer share one ANSI-aware truncation. Re-exported here so every
// existing import site keeps compiling.
export { truncate, stripAnsi } from '../../shared/text'
