-- VMaker 密度选型库结构：三张可扩展选型表 + 两张可独立维护的组合表（四档面素比与生成素材提示词）。
-- 由服务端在首次显式查询或新功能建模时于工作台数据目录创建 density-catalog.sqlite，user_version 原子迁移。
CREATE TABLE IF NOT EXISTS density_styles (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 40),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  guidance TEXT NOT NULL CHECK (length(guidance) BETWEEN 1 AND 160),
  factor REAL NOT NULL CHECK (factor > 0 AND factor <= 10)
) STRICT;

CREATE TABLE IF NOT EXISTS density_materials (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 40),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  guidance TEXT NOT NULL CHECK (length(guidance) BETWEEN 1 AND 160),
  roughness REAL NOT NULL CHECK (roughness >= 0 AND roughness <= 1),
  metalness REAL NOT NULL CHECK (metalness >= 0 AND metalness <= 1),
  clearcoat REAL NOT NULL CHECK (clearcoat >= 0 AND clearcoat <= 1),
  factor REAL NOT NULL CHECK (factor > 0 AND factor <= 10)
) STRICT;

CREATE TABLE IF NOT EXISTS density_forms (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 40),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  guidance TEXT NOT NULL CHECK (length(guidance) BETWEEN 1 AND 160),
  factor REAL NOT NULL CHECK (factor > 0 AND factor <= 10)
) STRICT;

CREATE TABLE IF NOT EXISTS density_form_ratios (
  style TEXT NOT NULL REFERENCES density_styles(key) ON UPDATE CASCADE ON DELETE CASCADE,
  material TEXT NOT NULL REFERENCES density_materials(key) ON UPDATE CASCADE ON DELETE CASCADE,
  form TEXT NOT NULL REFERENCES density_forms(key) ON UPDATE CASCADE ON DELETE CASCADE,
  low REAL NOT NULL CHECK (low > 0 AND low <= 10),
  medium REAL NOT NULL CHECK (medium > 0 AND medium <= 10),
  high REAL NOT NULL CHECK (high > 0 AND high <= 10),
  ultra REAL NOT NULL CHECK (ultra > 0 AND ultra <= 10),
  PRIMARY KEY (style, material, form)
) STRICT;

CREATE TABLE IF NOT EXISTS density_prompts (
  style TEXT NOT NULL REFERENCES density_styles(key) ON UPDATE CASCADE ON DELETE CASCADE,
  material TEXT NOT NULL REFERENCES density_materials(key) ON UPDATE CASCADE ON DELETE CASCADE,
  form TEXT NOT NULL REFERENCES density_forms(key) ON UPDATE CASCADE ON DELETE CASCADE,
  prompt TEXT NOT NULL CHECK (length(prompt) BETWEEN 1 AND 86),
  PRIMARY KEY (style, material, form)
) STRICT;
