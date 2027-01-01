/**
 * 纸胶带是否换成 HDR 的样子：这张相片有 HDR optimized，且当前屏幕声明支持 HDR。
 * 只影响胶带外观；卡片本身始终加载 SDR thumb，HDR 图只在查看大图时加载。
 */
export function photoCardTapeHdr(has_hdr_optimized: boolean | undefined, hdr_display: boolean): boolean {
  return has_hdr_optimized === true && hdr_display
}

/** 胶带上每个字的字盒、间距和整块网格的倾斜角，与 Tape.scss 的 6px 等宽字配套。 */
export const HDR_TAPE_MATRIX = {
  label: 'HDR',
  word_width: 12,
  word_height: 6,
  gap_x: 4,
  gap_y: 2,
  rotate: -30,
} as const

export const PROCESSING_TAPE_MATRIX = {
  ...HDR_TAPE_MATRIX,
  label: 'PROCESSING',
  // 6px 等宽字体每字约 3.6px，另有 0.2px 字距；十个字母不能复用 HDR 的 12px 字盒。
  word_width: 38,
} as const

export function tapePattern(processing: boolean, hdr: boolean) {
  return processing ? PROCESSING_TAPE_MATRIX : hdr ? HDR_TAPE_MATRIX : null
}

type TapeWord = {
  key: string
  /** 字盒中心在胶带局部坐标系里的位置，px */
  x: number
  y: number
}

/**
 * 只返回和胶带区域有交集的字。
 *
 * 字盒排列在一条倾斜 -30° 的网格上，网格以胶带中心为中心。
 * 先把旋转后字盒在胶带坐标里的外接框和胶带矩形求交，
 * 完全在胶带外的字不加入结果，所以胶带变宽时不会像固定矩阵那样只占中间一块，
 * 也不会为了铺满而渲染大量看不见的元素。
 *
 * 尺寸来自 photoCardTapeWidth() / PHOTO_CARD_TAPE_HEIGHT，已 clamp 在 38～96 × 17。
 */
export function tapeWords(width: number, height: number, matrix: typeof HDR_TAPE_MATRIX | typeof PROCESSING_TAPE_MATRIX): TapeWord[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return []
  }

  const rad = matrix.rotate * Math.PI / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const abs_cos = Math.abs(cos)
  const abs_sin = Math.abs(sin)

  const step_x = matrix.word_width + matrix.gap_x
  const step_y = matrix.word_height + matrix.gap_y

  // 字盒旋转后的半宽 / 半高
  const half_w = (matrix.word_width * abs_cos + matrix.word_height * abs_sin) / 2
  const half_h = (matrix.word_width * abs_sin + matrix.word_height * abs_cos) / 2

  // 把“胶带 + 字盒外扩”反旋到网格坐标系，得到需要考虑的列/行范围；最后仍用下面的相交判断精筛。
  const max_lx = (width / 2 + half_w) * abs_cos + (height / 2 + half_h) * abs_sin
  const max_ly = (width / 2 + half_w) * abs_sin + (height / 2 + half_h) * abs_cos
  const col_from = Math.floor(-max_lx / step_x) - 1
  const col_to = Math.ceil(max_lx / step_x) + 1
  const row_from = Math.floor(-max_ly / step_y) - 1
  const row_to = Math.ceil(max_ly / step_y) + 1

  const words: TapeWord[] = []
  for (let col = col_from; col <= col_to; col += 1) {
    for (let row = row_from; row <= row_to; row += 1) {
      const x = width / 2 + col * step_x * cos - row * step_y * sin
      const y = height / 2 + col * step_x * sin + row * step_y * cos
      // 字盒的轴对齐外接框与胶带矩形无交集：完全看不到，直接丢掉
      if (x + half_w <= 0 || x - half_w >= width || y + half_h <= 0 || y - half_h >= height) {
        continue
      }
      words.push({ key: `${col}:${row}`, x, y })
    }
  }
  return words
}
