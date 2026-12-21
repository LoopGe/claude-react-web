import type { ContextBucketId } from '../../../shared/context-usage'
import {
  IconAlertTriangle,
  IconBell,
  IconBrain,
  IconClipboardList,
  IconCommand,
  IconFileText,
  IconGlobe,
  IconImage,
  IconLayers,
  IconMessageCircle,
  IconNotebook,
  IconSettings,
  IconSparkles,
  IconTerminal,
  IconUsers,
  IconWorkflow,
} from '../../components/icons/ToolIcons'

/** Static bucket glyph: a switch keeps the icon component statically resolved
 *  (no component creation during render). */
export function BucketGlyph({ id, size = 14 }: { id: ContextBucketId; size?: number }) {
  switch (id) {
    case 'compaction': return <IconClipboardList size={size} />
    case 'chat': return <IconMessageCircle size={size} />
    case 'reasoning': return <IconBrain size={size} />
    case 'files': return <IconFileText size={size} />
    case 'shell': return <IconTerminal size={size} />
    case 'agents': return <IconUsers size={size} />
    case 'other_tools': return <IconLayers size={size} />
    case 'media': return <IconImage size={size} />
    case 'notices': return <IconBell size={size} />
    case 'baseline': return <IconSettings size={size} />
    case 'tool_catalog': return <IconCommand size={size} />
    case 'mcp_tools': return <IconGlobe size={size} />
    case 'mcp_instructions': return <IconNotebook size={size} />
    case 'skills': return <IconSparkles size={size} />
    case 'memory_files': return <IconFileText size={size} />
    case 'memory': return <IconBrain size={size} />
    case 'connector': return <IconWorkflow size={size} />
    case 'unattributed': return <IconAlertTriangle size={size} />
    default: return <IconLayers size={size} />
  }
}
