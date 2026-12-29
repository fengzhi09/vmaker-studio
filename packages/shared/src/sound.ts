import { z } from 'zod';

const maxTimeline = 300 * 1800;
const frame = z.number().int().min(0).max(maxTimeline);

function musicText(label: string, min: number, max: number) {
  const message = `${label}需为 ${min} 至 ${max} 字`;
  return z.string({ message }).trim().refine(text => {
    const length = Array.from(text).length;
    return length >= min && length <= max;
  }, message).refine(text => !/[\0\p{Cs}]/u.test(text), `${label}包含无效字符`);
}

export const McodeMusicRequestSchema = z.object({
  provider: z.enum(['mcode'], { message: '请选择 MCODE 音乐' }),
  kind: z.enum(['music'], { message: 'MCODE 只支持生成音乐' }),
  prompt: musicText('音乐描述', 10, 300),
  songName: musicText('歌名', 1, 200).optional(),
  lyrics: musicText('歌词', 10, 600).optional(),
}).strict('MCODE 音乐请求含有不支持的参数');

export const MusicModelNameSchema = z.string({ message: '模型名无效' })
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/, '模型名需为 1 至 96 位字母、数字或 _.:-')
  .refine(name => !/^(sk|ak|pk)-/i.test(name), '模型名不能填写疑似密钥');

export const MusicProviderSchema = z.enum(['mcode', 'official', 'ace-step', 'minimax-compatible']);
export const UrlMusicProviderSchema = z.enum(['ace-step', 'minimax-compatible']);

export type MusicProvider = z.infer<typeof MusicProviderSchema>;
export type UrlMusicProvider = z.infer<typeof UrlMusicProviderSchema>;

const MusicProfileSchema = z.object({
  url: z.string({ message: '服务地址无效' }).min(1, '服务地址不能为空').max(2048, '服务地址过长'),
  model: z.string({ message: '模型名无效' }).max(96, '模型名过长'),
  hasKey: z.boolean(),
}).strict('音乐档案含有不支持的字段').refine(profile => profile.model === '' || MusicModelNameSchema.safeParse(profile.model).success,
  { message: '模型名格式无效', path: ['model'] });

const MusicProfilesSchema = z.object({
  'ace-step': MusicProfileSchema.optional(),
  'minimax-compatible': MusicProfileSchema.optional(),
}).strict('音乐档案含有不支持的渠道').refine(profiles => profiles['minimax-compatible'] === undefined || profiles['minimax-compatible'].model !== '',
  { message: '兼容渠道需要模型名', path: ['minimax-compatible', 'model'] });

export const MusicSettingsSchema = z.object({
  revision: z.number({ message: '设置修订号无效' }).int('设置修订号无效').min(0, '设置修订号无效').safe(),
  provider: MusicProviderSchema,
  profiles: MusicProfilesSchema,
}).strict('音乐设置含有不支持的字段');

export const MusicSettingsSaveSchema = z.object({
  revision: z.number({ message: '设置修订号无效' }).int('设置修订号无效').min(0, '设置修订号无效').safe(),
  provider: MusicProviderSchema,
  url: z.string({ message: '服务地址无效' }).max(2048, '服务地址过长').optional(),
  model: z.string({ message: '模型名无效' }).max(96, '模型名过长').optional(),
  apiKey: z.string({ message: '密钥无效' }).max(2048, '密钥过长').optional(),
  clearKey: z.boolean({ message: '清除密钥参数无效' }).optional(),
}).strict('音乐设置请求含有不支持的字段');

export type MusicSettings = z.infer<typeof MusicSettingsSchema>;
export type MusicSettingsSave = z.infer<typeof MusicSettingsSaveSchema>;
export type MusicProfile = z.infer<typeof MusicProfileSchema>;

const legacySoundModel = z.enum(['local', 'music-2.6', 'music-3.0', 'mcode-music']);
const customModelName = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const customSoundModel = z.string().refine(value => {
  let model: string;
  if (value === 'ace-step:default') return true;
  if (value.startsWith('ace-step:')) model = value.slice('ace-step:'.length);
  else if (value.startsWith('minimax-compatible:')) model = value.slice('minimax-compatible:'.length);
  else return false;
  return customModelName.test(model) && !/^(sk|ak|pk)-/i.test(model);
}, '声音模型无效');

export const SoundAssetSchema = z.object({
  src: z.string().regex(/^[0-9a-f]{64}$/, '声音文件编号无效'),
  sourceFrames: frame.min(1).max(18000),
  model: z.union([legacySoundModel, customSoundModel]),
}).strict();

export const SoundClipSchema = SoundAssetSchema.extend({
  id: z.string().uuid(),
  kind: z.enum(['music', 'effect']),
  name: z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cs}]+$/u),
  start: frame.max(maxTimeline - 1),
  offset: frame,
  frames: frame.min(1),
  gain: z.number().min(0).max(1),
  fadeIn: frame,
  fadeOut: frame,
  loop: z.boolean(),
  muted: z.boolean(),
}).refine(s => s.offset < s.sourceFrames && (s.loop || s.offset + s.frames <= s.sourceFrames),
  '声音入点或时长超出源文件范围')
  .refine(s => s.fadeIn + s.fadeOut <= s.frames, '淡入淡出总时长不能超过声音片段');

export type SoundAsset = z.infer<typeof SoundAssetSchema>;
export type SoundClip = z.infer<typeof SoundClipSchema>;

export const AudioLibraryAssetSchema = SoundAssetSchema.extend({
  id: z.string().uuid().regex(/^[a-f0-9-]{36}$/),
  name: z.string().trim().min(1, '请输入音频名称').max(60, '音频名称最多 60 字').regex(/^[^\p{Cc}\p{Cs}]+$/u, '音频名称含非法字符'),
  kind: z.enum(['music', 'effect']),
  series: z.string().trim().min(1).max(40).regex(/^[^\p{Cc}\p{Cs}]+$/u, '剧目名称含非法字符').optional(),
  prompt: z.string().trim().max(1900).optional(),
  lyrics: z.string().trim().max(3500).optional(),
  createdAt: z.string().max(40).optional(),
}).strict();
export type AudioLibraryAsset = z.infer<typeof AudioLibraryAssetSchema>;

export const AudioLibrarySchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  assets: z.array(AudioLibraryAssetSchema),
}).strict().refine(({ assets }) => new Set(assets.map(a => a.id)).size === assets.length, '音频素材编号重复');
export type AudioLibrary = z.infer<typeof AudioLibrarySchema>;

/** 缩短画面不改动音轨。只播放和导出仍在时间线上的部分。 */
export function hasSound(sounds: SoundClip[] | undefined, totalFrames: number): boolean {
  return !!sounds?.some(s => !s.muted && s.gain > 0 && s.start < totalFrames);
}
