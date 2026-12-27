import { Text as KonvaText } from 'react-konva'
import type { WatermarkAnnotation } from '../../types/annotation'

interface WatermarkNodeProps {
  annotation: WatermarkAnnotation
  effectiveZoom: number
  stageWidth: number
  stageHeight: number
}

export function WatermarkNode({ annotation, effectiveZoom, stageWidth, stageHeight }: WatermarkNodeProps) {
  // Points, like everything stored: what print and the saved PDF draw.
  const fontSize = annotation.fontSize * effectiveZoom
  // One line, however long, as in the saved file. Konva cuts a line off at the
  // box's width, so the box is wider than any text of this many letters.
  const width = Math.max(stageWidth, (annotation.text.length + 1) * fontSize * 1.5)

  return (
    <KonvaText
      text={annotation.text}
      x={stageWidth / 2}
      y={stageHeight / 2}
      width={width}
      wrap="none"
      align="center"
      fontSize={fontSize}
      fill={annotation.color}
      opacity={annotation.opacity}
      rotation={annotation.rotation}
      offsetX={width / 2}
      offsetY={fontSize / 2}
      listening={false}
    />
  )
}
