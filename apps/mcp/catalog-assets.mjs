import {
  objectSchema, uuid, seriesName, assetPack, READ, WRITE,
} from './catalog-schemas.mjs';

const nullableSeries = {
  description: '目标系列名（1-40 字），或 null 明确表示全局通用库',
  oneOf: [{ type: 'string', minLength: 1, maxLength: 40 }, { type: 'null' }],
};

const idsList = (description) => ({
  type: 'array', maxItems: 200, uniqueItems: true,
  items: uuid(description), description,
});

export const assetsCatalog = [
  {
    name: 'vmaker_assets_series_clone',
    description: '克隆素材/模型/音频到目标系列（生成本机新 id，不改来源；可去重命名）。传 sourceSeries 克隆整系列，或显式 assetIds/modelIds/audioIds（一旦显式给出任一 id，只克隆列出的条目）；至少提供 sourceSeries 或一个 id 数组。可选 targetSeries（字符串或 null 表示全局库，省略则沿用来源系列）。返回 {targetSeries, cloned:{assets,models,audios}, library, models, audios}。',
    inputSchema: objectSchema('克隆资产参数', {
      sourceSeries: seriesName('来源系列名'),
      targetSeries: nullableSeries,
      assetIds: idsList('要克隆的素材库 UUID 列表'),
      modelIds: idsList('要克隆的模型库 UUID 列表'),
      audioIds: idsList('要克隆的音频库 UUID 列表'),
    }),
    annotations: WRITE,
    run: (args, ctx) => {
      const ids = [args.assetIds, args.modelIds, args.audioIds].some((list) => Array.isArray(list) && list.length > 0);
      if (!args.sourceSeries && !ids) throw new Error('需要提供 sourceSeries 或至少一个 assetIds/modelIds/audioIds');
      return ctx.rpc('assets.series.clone', {
        ...(args.sourceSeries !== undefined ? { sourceSeries: args.sourceSeries } : {}),
        ...(args.targetSeries !== undefined ? { targetSeries: args.targetSeries } : {}),
        ...(args.assetIds !== undefined ? { assetIds: args.assetIds } : {}),
        ...(args.modelIds !== undefined ? { modelIds: args.modelIds } : {}),
        ...(args.audioIds !== undefined ? { audioIds: args.audioIds } : {}),
      });
    },
  },
  {
    name: 'vmaker_assets_series_export',
    description: '导出资产包（只读，不修改本机库）。可按 series 或显式 assetIds/modelIds/audioIds 过滤；都不传则导出全部。includeFiles 默认 true，会把引用的媒体/模型/音频以 Base64 内嵌（总量上限 96 MiB，超限需分批）。返回 AssetPack：{version:1,exportedAt,sourceSeries?,assets,models,audios,files?:[{kind,id,base64}]}；结果可能很大。',
    inputSchema: objectSchema('导出资产包参数', {
      series: seriesName('按来源系列名过滤（可选）'),
      assetIds: idsList('按素材 UUID 精确过滤'),
      modelIds: idsList('按模型 UUID 精确过滤'),
      audioIds: idsList('按音频 UUID 精确过滤'),
      includeFiles: { type: 'boolean', description: '是否内嵌媒体文件 Base64，默认 true' },
    }),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('assets.series.export', {
      ...(args.series !== undefined ? { series: args.series } : {}),
      ...(args.assetIds !== undefined ? { assetIds: args.assetIds } : {}),
      ...(args.modelIds !== undefined ? { modelIds: args.modelIds } : {}),
      ...(args.audioIds !== undefined ? { audioIds: args.audioIds } : {}),
      ...(args.includeFiles !== undefined ? { includeFiles: args.includeFiles } : {}),
    }),
  },
  {
    name: 'vmaker_assets_series_import',
    description: '导入资产包（先完整校验内嵌文件哈希/格式与媒体引用，再写入本机媒体库并分配新 id；不删除原有素材，重名自动加序号）。必填 pack（AssetPack 对象，通常来自 vmaker_assets_series_export 或用户提供的导出 JSON）；可选 targetSeries（字符串或 null 导入全局库，省略时沿用 pack.sourceSeries）。返回 {targetSeries, imported:{assets,models,audios,files}, library, models, audios}。',
    inputSchema: objectSchema('导入资产包参数', {
      pack: assetPack,
      targetSeries: nullableSeries,
    }, ['pack']),
    annotations: WRITE,
    run: (args, ctx) => {
      if (!args.pack || typeof args.pack !== 'object' || Array.isArray(args.pack)) {
        throw new Error('pack 必须是资产包 JSON 对象');
      }
      return ctx.rpc('assets.series.import', {
        pack: args.pack,
        ...(args.targetSeries !== undefined ? { targetSeries: args.targetSeries } : {}),
      });
    },
  },
];
