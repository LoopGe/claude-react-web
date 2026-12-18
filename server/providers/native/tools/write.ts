// server/providers/native/tools/write.ts
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { resolveWritableTarget } from '../path-fence.js'
import { type ToolDef } from './types.js'
import { withSandboxEscalationSchema } from '../../../../shared/sandbox-escalation.js'

export const writeTool: ToolDef<{ file_path: string; content: string }> = {
  name: 'Write',
  sandboxEscalation: 'operation',
  description: 'Create or fully replace a UTF-8 text file.',
  guidance: 'Prefer Edit over Write for existing files; Write creates or fully replaces a file.',
  promptOrder: 110,
  schema: withSandboxEscalationSchema({
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path to write: relative to the session working directory, or an absolute path inside it or an additional working directory.' },
      content: { type: 'string', description: 'Full file content.' },
    },
    required: ['file_path', 'content'],
  }, 'operation'),
  async run(input, ctx) {
    const abs = await resolveWritableTarget(
      ctx.cwd,
      input.file_path,
      ctx.extraRoots?.write,
      { allowOutsideRoots: ctx.sandboxEscalation !== undefined },
    )
    await ctx.assertWriteAllowed?.(abs)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, input.content, 'utf-8')
    return { text: `wrote ${input.file_path} (${Buffer.byteLength(input.content, 'utf-8')} bytes)` }
  },
}
