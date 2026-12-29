/**
 * 30 格结构设计稿版式唯一语义来源（6 列 × 5 行）。
 * 生成提示与界面说明都从这里派生，避免在组件中重复行列表述。
 */
export const PROP_STRUCTURE_SHEET_GRID = { cols: 6, rows: 5, total: 30 } as const;
export const PROP_STRUCTURE_SHEET_SIZE = { width: 5120, height: 3328 } as const;
export const PROP_STRUCTURE_SHEET_HEADER = '5120×3328 横版白底 6 列×5 行 30 格结构设计稿';
export const PROP_STRUCTURE_SHEET_VIEW_RULE =
  '同一设备固定不动、只移动相机（不是旋转图片），正交平行投影无透视；主测量取第1行 6 个正交面，第2行 6 个斜视用于检查，第5行 6 张换肤仅改变外壳颜色（RGB），同形同部件，不计几何。';

export const PROP_STRUCTURE_SHEET_ROW_SPECS = [
  {
    key: 'orthographic',
    title: '正交六面',
    cells: ['正面', '左侧（车头朝右）', '背面', '右侧（车头朝左）', '顶视（车头朝右）', '底视（车头朝右）'],
  },
  {
    key: 'oblique',
    title: '斜视六图（相机上下仰俯约35°，三字依次为左右-前后-上下，中=该轴坐标0居中）',
    cells: ['右前上', '左后下', '右中上', '左中下', '中前上', '中后下'],
  },
  {
    key: 'assembly',
    title: '装配六图',
    cells: ['原位拆盖俯视（车头向右，各件原位）', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写'],
  },
  {
    key: 'mechanical',
    title: '机械六图',
    cells: ['纵剖（从左看，车头向右）', '横剖（从前看）', '驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写'],
  },
  {
    key: 'skin',
    title: '换肤六图（RGB 仅改变外壳颜色，同形同部件，不计几何）',
    cells: ['红色右上', '红色左下', '绿色右上', '绿色左下', '蓝色右上', '蓝色左下'],
  },
] as const;

export const PROP_STRUCTURE_SHEET_ROWS: readonly string[] = PROP_STRUCTURE_SHEET_ROW_SPECS.map(
  (spec, index) =>
    `第${index + 1}行${spec.title}：${spec.cells.join('、')}${index === PROP_STRUCTURE_SHEET_ROW_SPECS.length - 1 ? '。' : '；'}`,
);

export const PROP_STRUCTURE_SHEET_LAYOUT_COPY =
  PROP_STRUCTURE_SHEET_HEADER + '。' + PROP_STRUCTURE_SHEET_VIEW_RULE + PROP_STRUCTURE_SHEET_ROWS.join('');

export const PROP_STRUCTURE_SHEET_START_PROMPT =
  '按6列×5行生成1张30格结构设计稿，调用H3 Image 1次，可能消耗生图额度，过程中可停止';
