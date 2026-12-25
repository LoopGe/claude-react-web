// Final-deliverable declarations. DSH's present tool records paths without
// reading or copying file contents; the transcript's turn-tail delivery cards
// read the successful calls from the conversation.
import { lstat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { PRESENT_MAX_FILES, PRESENT_TOOL_NAME, type PresentedFile } from '../../../../shared/present.js'
import { NativeFileUnavailableError, resolveNativeReadTarget } from '../file-read.js'
import { ToolInputError, type ToolDef } from './types.js'

export const PRESENT_GUIDANCE =
  'Present final deliverable files the user should open separately; link files in your message for inline or earlier review, and do not present edited source files just to list them.'

interface PresentInput {
  files?: Array<{ path?: unknown; description?: unknown }>
}

function presentError(path: unknown): ToolInputError {
  return new ToolInputError(
    `Cannot present ${JSON.stringify(path)}: file not found or not a regular file. `
    + 'Check the path, create the file if needed, and retry.',
  )
}

export const presentTool: ToolDef<PresentInput> = {
  name: PRESENT_TOOL_NAME,
  description:
    'Declare existing files as final deliverables for the user. '
    + 'Hosts may show presented files only after your turn ends, so call it once the files are final. '
    + 'If the user needs to review files earlier, link them in your message. '
    + 'Use it when the user needs a separate file, especially Office documents, spreadsheets, and slide decks; '
    + 'prefer your final response when that suffices. The user opens the current files; their contents are not copied.',
  guidance: PRESENT_GUIDANCE,
  promptOrder: 200,
  readOnlyHint: true,
  isConcurrencySafe: () => true,
  schema: {
    type: 'object',
    properties: {
      files: {
        type: 'array',
        description: 'Usually the 1-2 most important deliverables; at most 4 per call.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: {
              type: 'string',
              description: 'Path of an existing regular file. Relative paths use the session working directory.',
            },
            description: { type: 'string', description: 'Brief description for the user.' },
          },
          required: ['path'],
        },
      },
    },
    required: ['files'],
  },
  async run(input, ctx) {
    const files = input.files
    if (!Array.isArray(files) || files.length < 1 || files.length > PRESENT_MAX_FILES) {
      throw new ToolInputError(`Present accepts 1 to ${PRESENT_MAX_FILES} files`)
    }
    const presented: PresentedFile[] = []
    for (const file of files) {
      if (file === null || typeof file !== 'object' || Array.isArray(file)) throw presentError(file)
      const rawPath = (file as { path?: unknown }).path
      if (typeof rawPath !== 'string' || rawPath.trim() === '') throw presentError(rawPath)
      const description = (file as { description?: unknown }).description
      const requested = rawPath.trim()
      // DSH rejects a final symlink or non-regular entry before resolving;
      // resolveNativeReadTarget alone would follow a symlink to a regular file.
      try {
        const entry = await lstat(isAbsolute(requested) ? resolve(requested) : resolve(ctx.cwd, requested))
        if (!entry.isFile()) throw presentError(rawPath)
      } catch (err) {
        if (err instanceof ToolInputError) throw err
        throw presentError(rawPath)
      }
      let absolutePath: string
      try {
        absolutePath = (await resolveNativeReadTarget(ctx.cwd, requested, ctx.extraRoots?.read)).absolutePath
      } catch (err) {
        if (err instanceof NativeFileUnavailableError) {
          throw new ToolInputError(`Cannot present ${JSON.stringify(rawPath)}: ${err.message}`)
        }
        throw err
      }
      const entry: PresentedFile = { path: absolutePath }
      if (typeof description === 'string' && description.trim() !== '') entry.description = description.trim()
      presented.push(entry)
    }
    return { text: presented.map((file) => `Presented ${file.path}`).join('\n') }
  },
}
