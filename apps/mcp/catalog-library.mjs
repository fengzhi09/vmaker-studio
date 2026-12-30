import {
  objectSchema, uuid, revisionField, confirmField, libraryAsset, audioAsset, outfit, actionPlan, READ, OVERWRITE,
} from './catalog-schemas.mjs';

const empty = objectSchema('本工具无输入参数', {});

function requireConfirm(args, label) {
  if (args.confirm !== true) throw new Error('删除' + label + '必须显式传入 confirm: true');
}

export const libraryCatalog = [
  {
    name: 'vmaker_library_list_all',
    description: '列出本机素材库（人物/场景/动作）。无输入参数。返回 {revision, assets:[LibraryAsset...]}，条目结构按 kind 不同，见保存工具 schema 描述。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('library.list.all', {}),
  },
  {
    name: 'vmaker_library_save_one',
    description: '保存或按 asset.id 覆盖素材库条目（人物/场景/动作）。必填 revision（取自 library.list.all）与 asset（LibraryAssetSchema，可按 kind 为 character/scene/action；建议从列表取现有条目修改后回存）。关联的 JPEG 与模型编号必须已存在于本机，否则拒绝；内置素材只读；同类型+系列同名会拒绝。返回 {revision, assets}。覆盖已有 id 会替换原条目。',
    inputSchema: objectSchema('保存素材库条目参数', {
      revision: revisionField(),
      asset: libraryAsset,
    }, ['revision', 'asset']),
    annotations: OVERWRITE,
    run: (args, ctx) => ctx.rpc('library.save.one', { revision: args.revision, asset: args.asset }),
  },
  {
    name: 'vmaker_library_delete_one',
    description: '删除素材库条目（内置素材不可删除，删除不可恢复）。必填 revision（取自 library.list.all）、id（素材 UUID）与 confirm:true。返回 {revision, assets}。',
    inputSchema: objectSchema('删除素材库条目参数', {
      revision: revisionField(),
      id: uuid('要删除的素材 UUID'),
      confirm: confirmField(),
    }, ['revision', 'id', 'confirm']),
    annotations: OVERWRITE,
    run: (args, ctx) => {
      requireConfirm(args, '素材');
      return ctx.rpc('library.delete.one', { revision: args.revision, id: args.id });
    },
  },
];

export const audioCatalog = [
  {
    name: 'vmaker_audio_list_all',
    description: '列出本机音频素材库。无输入参数。返回 {revision, assets:[{id,src,name,kind,sourceFrames,model,series?,prompt?,lyrics?,createdAt?}]}。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('audio.list.all', {}),
  },
  {
    name: 'vmaker_audio_save_one',
    description: '保存或按 asset.id 覆盖音频素材。必填 revision（取自 audio.list.all）与 asset（AudioLibraryAssetSchema；src 必须是已存在于本机 media/<sha256>.mp3 的 MP3 内容编号）。返回 {revision, assets}。同系列同名会拒绝（DUPLICATE）；覆盖已有 id 会替换原条目。',
    inputSchema: objectSchema('保存音频素材参数', {
      revision: revisionField(),
      asset: audioAsset,
    }, ['revision', 'asset']),
    annotations: OVERWRITE,
    run: (args, ctx) => ctx.rpc('audio.save.one', { revision: args.revision, asset: args.asset }),
  },
  {
    name: 'vmaker_audio_delete_one',
    description: '删除音频素材（不可恢复）。必填 revision（取自 audio.list.all）、id（音频素材 UUID）与 confirm:true。返回 {revision, assets}。',
    inputSchema: objectSchema('删除音频素材参数', {
      revision: revisionField(),
      id: uuid('要删除的音频素材 UUID'),
      confirm: confirmField(),
    }, ['revision', 'id', 'confirm']),
    annotations: OVERWRITE,
    run: (args, ctx) => {
      requireConfirm(args, '音频素材');
      return ctx.rpc('audio.delete.one', { revision: args.revision, id: args.id });
    },
  },
];

export const partsCatalog = [
  {
    name: 'vmaker_parts_list_all',
    description: '列出本机服装（outfits）与动作计划（plans）库。无输入参数。返回 {revision, outfits:[Outfit], plans:[ActionPlan]}。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('parts.list.all', {}),
  },
  {
    name: 'vmaker_parts_save_one',
    description: '保存或按 asset.id 覆盖服装或动作计划。必填 revision（取自 parts.list.all）、kind（outfit 或 plan）与对应 asset（OutfitSchema 或 ActionPlanSchema）。服装的贴图/设定图编号必须已存在于本机；同类同名会拒绝。返回 {revision, outfits, plans}。覆盖已有 id 会替换原条目。',
    inputSchema: objectSchema('保存服装或动作参数', {
      revision: revisionField(),
      kind: { type: 'string', enum: ['outfit', 'plan'], description: 'outfit 服装 / plan 动作计划' },
      asset: { type: 'object', description: 'kind=outfit 时为 OutfitSchema，kind=plan 时为 ActionPlanSchema', oneOf: [outfit, actionPlan] },
    }, ['revision', 'kind', 'asset']),
    annotations: OVERWRITE,
    run: (args, ctx) => ctx.rpc('parts.save.one', { revision: args.revision, kind: args.kind, asset: args.asset }),
  },
  {
    name: 'vmaker_parts_delete_one',
    description: '删除服装或动作计划（不可恢复）。必填 revision（取自 parts.list.all）、kind（outfit 或 plan）、id（UUID）与 confirm:true。返回 {revision, outfits, plans}。',
    inputSchema: objectSchema('删除服装或动作参数', {
      revision: revisionField(),
      kind: { type: 'string', enum: ['outfit', 'plan'], description: 'outfit 服装 / plan 动作计划' },
      id: uuid('要删除的服装或动作 UUID'),
      confirm: confirmField(),
    }, ['revision', 'kind', 'id', 'confirm']),
    annotations: OVERWRITE,
    run: (args, ctx) => {
      requireConfirm(args, '服装或动作');
      return ctx.rpc('parts.delete.one', { revision: args.revision, kind: args.kind, id: args.id });
    },
  },
];
