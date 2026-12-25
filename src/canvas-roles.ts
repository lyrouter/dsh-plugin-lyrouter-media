export type CanvasEdgeRole =
  | 'edit_source'
  | 'edit_extra'
  | 'mask'
  | 'first_frame'
  | 'last_frame'
  | 'reference_image'
  | 'input_reference'
  | 'video_reference'
  | 'reference_audio'

export const EDGE_ROLE_LABELS: Record<CanvasEdgeRole, string> = {
  edit_source: '源图',
  edit_extra: '参考图',
  mask: '遮罩',
  first_frame: '首帧',
  last_frame: '尾帧',
  reference_image: '参考图',
  input_reference: '输入参考',
  video_reference: '参考视频',
  reference_audio: '参考音频',
}

export function isVideoReferenceRole(role: unknown): role is 'input_reference' | 'video_reference' {
  return role === 'input_reference' || role === 'video_reference'
}

// Keep the stored defaults stable. The raw label also describes references to prompt enhancement.
const videoNames = ['参考视频', '输入参考']
const maskNames = ['蒙版', '遮罩']

export function roleNames(role?: CanvasEdgeRole): readonly string[] {
  if (isVideoReferenceRole(role)) return videoNames
  if (role === 'mask') return maskNames
  if (role === 'edit_source') return ['源图', '改图']
  return role ? [EDGE_ROLE_LABELS[role]] : []
}

type LabeledEdge = { role?: CanvasEdgeRole; label?: string }

export function displayRoleLabel({ role, label }: LabeledEdge): string {
  if (label === '输入参考') return '参考视频'
  if (label === '遮罩') return '蒙版'
  return label || roleNames(role)[0] || '参考图'
}

// A user label describes the clip or image and follows it through role changes.
// Only replace the previous role's built-in names, including their old spellings.
export function labelForRole(edge: LabeledEdge, role: CanvasEdgeRole): string {
  if (edge.label && (edge.role === role || !roleNames(edge.role).includes(edge.label))) return edge.label
  return EDGE_ROLE_LABELS[role]
}
