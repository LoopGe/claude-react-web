// server/providers/native/tools/ask-user-question.test.ts
import { describe, expect, it } from 'vitest'
import { PermissionBroker } from '../../../permission-broker.js'
import type { Session } from '../../../session-types.js'
import { makeSessionRuntime } from '../../../__test-utils__/session.js'
import { ASK_USER_QUESTION_GUIDANCE, askUserQuestionTool } from './ask-user-question.js'
import type { ToolContext } from './types.js'

const ctx = (): ToolContext => ({ cwd: process.cwd(), signal: new AbortController().signal })

describe('askUserQuestionTool', () => {
  it('pins the exact schema the broker parses', () => {
    expect(askUserQuestionTool.schema).toEqual({
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: 'The questions to ask the user (1–4).',
          items: {
            type: 'object',
            properties: {
              question: {
                type: 'string',
                description:
                  'The complete question, phrased as a question. Do not include the selection mode (single- or multi-select); multiSelect controls that.',
              },
              header: {
                type: 'string',
                description: 'Short label shown as a chip beside the question, ideally 12 characters or fewer.',
              },
              options: {
                type: 'array',
                description: 'The available choices (2–4 distinct options).',
                items: {
                  type: 'object',
                  properties: {
                    label: {
                      type: 'string',
                      description: 'Short display text for the option (1–5 words).',
                    },
                    description: {
                      type: 'string',
                      description: 'One sentence explaining what the option means or implies.',
                    },
                    preview: {
                      type: 'string',
                      description:
                        'Optional markdown preview shown with the option, for comparing layouts, code, or designs.',
                    },
                  },
                },
              },
              multiSelect: {
                type: 'boolean',
                description:
                  'Set true when the user may select more than one option; set false for a single choice. Never encode the selection mode in the question text.',
              },
            },
          },
        },
      },
      required: ['questions'],
    })
  })

  it('tells the model that multiSelect, not the question text, controls the mode', () => {
    const schema = askUserQuestionTool.schema as {
      properties: {
        questions: { items: { properties: Record<string, { description?: string }> } }
      }
    }
    const fields = schema.properties.questions.items.properties
    expect(fields.multiSelect.description).toContain('more than one')
    expect(fields.multiSelect.description).toContain('selection mode in the question text')
    expect(ASK_USER_QUESTION_GUIDANCE).toContain('Always include multiSelect')
    expect(ASK_USER_QUESTION_GUIDANCE).toContain('Never put the selection mode in the question text')
    expect(askUserQuestionTool.description).not.toContain('multiple-choice')
  })

  it('pins prompt order 195 so it sorts after NotebookEdit and before the MCP base', () => {
    expect(askUserQuestionTool.promptOrder).toBe(195)
  })

  it('fails loudly in bypassPermissions, where no dialog exists', async () => {
    const result = await askUserQuestionTool.run({ questions: [] }, ctx())
    expect(result).toEqual({
      text: 'AskUserQuestion requires an interactive dialog; bypassPermissions has no dialog',
      isError: true,
    })
  })

  it('schema-shaped input becomes a pending kind:question through the broker', async () => {
    const broker = new PermissionBroker(() => undefined)
    const session = {
      meta: { id: 'native-ask', provider: 'native', createdAt: 0, lastActivityAt: 0, permissionMode: 'default', messageCount: 0, terminated: false },
      runtime: makeSessionRuntime(),
      services: { handle: {} },
    } as unknown as Session
    const canUseTool = broker.buildCanUseTool(session, () => {})
    const ac = new AbortController()
    // The model builds this input from `askUserQuestionTool.schema`.
    const input = {
      questions: [
        {
          question: 'Which database?',
          header: 'Storage',
          options: [
            { label: 'SQLite', description: 'Embedded' },
            { label: 'Postgres', preview: 'postgres://…' },
          ],
          multiSelect: false,
        },
      ],
    }
    const promise = canUseTool('AskUserQuestion', input, {
      toolUseID: 'tu-q1',
      requestId: 'req-q1',
      signal: ac.signal,
      title: 'Ask',
      displayName: 'AskUserQuestion',
      description: '',
      suggestions: [],
    })

    expect(broker.pendingOf(session).size).toBe(1)
    const pending = Array.from(broker.pendingOf(session).values())[0]
    expect(pending.kind).toBe('question')
    if (pending.kind === 'question') {
      expect(pending.questions).toEqual([
        {
          question: 'Which database?',
          header: 'Storage',
          multiSelect: false,
          options: [
            { label: 'SQLite', description: 'Embedded', preview: undefined },
            { label: 'Postgres', description: undefined, preview: 'postgres://…' },
          ],
        },
      ])
    }

    // The question waits for the user; abort settles it for the test.
    ac.abort()
    const result = await promise
    expect(result.behavior).toBe('deny')
  })
})
