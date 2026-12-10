// server/providers/native/tools/ask-user-question.ts
//
// AskUserQuestion is an interactive tool, not a file operation: the permission
// broker always intercepts it before `run` — including under
// bypassPermissions, which never bypasses a dialog — and resolves the call with
// the user's answers as a DENIAL payload (see permission-broker.ts), which
// loop.ts emits as a normal tool result.
// `run` is the fallback for a session with no answerer at all (no canUseTool
// handler registered), where failing loudly beats pretending the user answered.
import type { ToolDef } from './types.js'

/** The AskUserQuestion prompt-section guidance (registered by the provider's
 *  static `TOOLS` loop through `promptOrder`). */
export const ASK_USER_QUESTION_GUIDANCE =
  'Use AskUserQuestion to ask the user 1–4 clarifying questions with 2–4 options each when a decision needs their input. Always include multiSelect on every question: true when the user may choose more than one option, false for a single choice. Never put the selection mode in the question text; the dialog renders it from multiSelect. The answers come back as the tool result.'

export const askUserQuestionTool: ToolDef = {
  name: 'AskUserQuestion',
  description:
    'Ask the user one or more questions with selectable options when a decision needs their input; set multiSelect when more than one option may be chosen.',
  guidance: ASK_USER_QUESTION_GUIDANCE,
  promptOrder: 195,
  schema: {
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
  },
  async run() {
    return {
      text: 'AskUserQuestion requires an interactive dialog; bypassPermissions has no dialog',
      isError: true,
    }
  },
}
