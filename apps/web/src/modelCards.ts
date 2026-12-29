import type { AiRole, AiSource } from '@vmaker/shared';

export type ModelCard = {
  id: string;
  title: string;
  description: string;
  href?: string;
  linkLabel?: string;
  recommended?: boolean;
};

const M4_LINK = 'https://platform.minimax.io/docs/guides/models-intro';
const FLASH_LINK = 'https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash';
const IMAGE_DOC = 'https://platform.minimax.io/docs/api-reference/image-generation-h3-generations';
const SPEECH_DOC = 'https://platform.minimax.io/docs/api-reference/speech-t2a-http';
const MUSIC_DOC = 'https://platform.minimax.io/docs/api-reference/music-generation';
const MCODE_LINK = 'https://github.com/MiniMax-AI/minimax-code';
const QWEN_TEXT_LINK = 'https://huggingface.co/Qwen/Qwen3.5-9B';
const QWEN_IMAGE_LINK = 'https://huggingface.co/Qwen/Qwen-Image';
const QWEN_TTS_17B_LINK = 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice';
const QWEN_TTS_06B_LINK = 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice';
const ACE_STEP_LINK = 'https://huggingface.co/ACE-Step/Ace-Step1.5';
const OMNIVOICE_LINK = 'https://huggingface.co/Serveurperso/OmniVoice-GGUF';

const freezeCards = (cards: ModelCard[]): readonly ModelCard[] =>
  Object.freeze(cards.map((card) => Object.freeze({ ...card })));

const M4 = (recommended: boolean, description: string): ModelCard => ({
  id: 'MiniMax-M4',
  title: 'MiniMax-M4',
  description,
  href: M4_LINK,
  linkLabel: '官方模型说明',
  recommended,
});

const FLASH = (recommended: boolean, description: string): ModelCard => ({
  id: 'MiniMax-M3.1-Flash',
  title: 'MiniMax-M3.1-Flash',
  description,
  href: FLASH_LINK,
  linkLabel: '官方模型卡',
  recommended,
});

const MINIMAX_DIRECTOR = freezeCards([
  M4(true, '适合剧本、复杂分镜与 3D 运镜导演，综合能力更强'),
  FLASH(false, '响应快，适合快速改稿，不支持本系统的动作审查'),
]);
const MINIMAX_CODE = freezeCards([
  M4(true, '适合 3D 建模编程（Sculta CAD / 场景图）和动作检查，可单独选强建模模型'),
  FLASH(false, '响应快，适合轻量 3D 试模或调整剪辑参数，不支持本系统的动作审查'),
]);
const MINIMAX_AGENT_REASON = freezeCards([
  FLASH(true, '响应快，适合快速改稿或调整剪辑参数，不支持本系统的动作审查'),
  M4(false, '适合复杂剧本、分镜和动作检查，综合能力更强'),
]);

const MINIMAX_IMAGE = freezeCards([
  {
    id: 'MiniMax-H3-Image',
    title: 'MiniMax-H3-Image',
    description: '默认推荐，适合人物和全景设计图',
    href: IMAGE_DOC,
    linkLabel: '官方文档',
    recommended: true,
  },
  {
    id: 'MiniMax-H3-Image-Highspeed',
    title: 'MiniMax-H3-Image-Highspeed',
    description: '速度更快，但不适配目前的人物和全景设计图',
    href: IMAGE_DOC,
    linkLabel: '官方文档',
    recommended: false,
  },
]);

const MINIMAX_TTS = freezeCards([
  {
    id: 'speech-2.8-hd',
    title: 'speech-2.8-hd',
    description: '默认推荐，音质更好',
    href: SPEECH_DOC,
    linkLabel: '官方文档',
    recommended: true,
  },
  {
    id: 'speech-2.8-turbo',
    title: 'speech-2.8-turbo',
    description: '生成更快，适合快速配音和预览',
    href: SPEECH_DOC,
    linkLabel: '官方文档',
    recommended: false,
  },
]);

const MINIMAX_MUSIC = freezeCards([
  {
    id: 'default',
    title: 'MiniMax 直连音乐',
    description: '使用工作台的 MiniMax 授权调用 music-2.6，需要账号开通音乐权限',
    href: MUSIC_DOC,
    linkLabel: '官方文档',
    recommended: true,
  },
]);

const MCODE_AUTO = (kind: string): readonly ModelCard[] => freezeCards([
  {
    id: 'auto',
    title: '平台自动选择',
    description: `由 MCODE 平台自动选择${kind}模型，不指定具体版本`,
    href: MCODE_LINK,
    linkLabel: 'MCODE 官方仓库',
    recommended: true,
  },
]);

const MCODE_IMAGE = MCODE_AUTO('图像');
const MCODE_TTS = MCODE_AUTO('配音');
const MCODE_MUSIC = MCODE_AUTO('音乐');

const LOCAL_TEXT = freezeCards([
  {
    id: 'Qwen/Qwen3.5-9B',
    title: 'Qwen3.5-9B',
    description: '本地文本建议模型，也可填写实际部署的模型 ID',
    href: QWEN_TEXT_LINK,
    linkLabel: '官方模型卡',
    recommended: true,
  },
]);

const LOCAL_IMAGE = freezeCards([
  {
    id: 'Qwen/Qwen-Image',
    title: 'Qwen-Image',
    description: '本地生图建议模型，也可填写实际部署的模型 ID',
    href: QWEN_IMAGE_LINK,
    linkLabel: '官方模型卡',
    recommended: true,
  },
]);

const LOCAL_TTS = freezeCards([
  {
    id: 'omnivoice',
    title: 'OmniVoice Q8',
    description: '本机 64 个中英男女老中青少预置音色，可手输自定义音色',
    href: OMNIVOICE_LINK,
    linkLabel: '官方模型卡',
    recommended: true,
  },
  {
    id: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
    title: 'Qwen3-TTS 1.7B',
    description: '9 个预设音色，可按台词调整情绪和节奏',
    href: QWEN_TTS_17B_LINK,
    linkLabel: '官方模型卡',
    recommended: false,
  },
  {
    id: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
    title: 'Qwen3-TTS 0.6B',
    description: '同样 9 个音色，适合试音，不支持情绪指令',
    href: QWEN_TTS_06B_LINK,
    linkLabel: '官方模型卡',
    recommended: false,
  },
]);

const LOCAL_MUSIC = freezeCards([
  {
    id: 'ace-step',
    title: 'ACE-Step 1.5',
    description: '本地配乐和人声推荐方案，使用 ACE-Step 协议',
    href: ACE_STEP_LINK,
    linkLabel: '官方模型卡',
    recommended: true,
  },
  {
    id: 'minimax-compatible',
    title: '自定义音乐服务',
    description: '兼容 /v1/music_generation，按服务实际型号调用',
    href: MUSIC_DOC,
    linkLabel: '官方文档',
    recommended: false,
  },
]);

const CARDS: Record<AiRole | 'music', Record<AiSource, readonly ModelCard[]>> = {
  director: { mcode: MINIMAX_DIRECTOR, minimax: MINIMAX_DIRECTOR, local: LOCAL_TEXT },
  code: { mcode: MINIMAX_CODE, minimax: MINIMAX_CODE, local: LOCAL_TEXT },
  agent: { mcode: MINIMAX_AGENT_REASON, minimax: MINIMAX_AGENT_REASON, local: LOCAL_TEXT },
  reason: { mcode: MINIMAX_AGENT_REASON, minimax: MINIMAX_AGENT_REASON, local: LOCAL_TEXT },
  image: { mcode: MCODE_IMAGE, minimax: MINIMAX_IMAGE, local: LOCAL_IMAGE },
  tts: { mcode: MCODE_TTS, minimax: MINIMAX_TTS, local: LOCAL_TTS },
  music: { mcode: MCODE_MUSIC, minimax: MINIMAX_MUSIC, local: LOCAL_MUSIC },
};

export function getModelCards(role: AiRole | 'music', source: AiSource): readonly ModelCard[] {
  return CARDS[role]?.[source] ?? Object.freeze([]);
}
