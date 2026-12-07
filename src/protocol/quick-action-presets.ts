/**
 * The quick actions every install starts with, in English and Vietnamese. A preset the person has
 * not changed follows the interface language; an edited one is stored and stays as edited.
 */
import { customActionSchema, type CustomAction, type CustomActionInput } from './quick-actions';

export type PresetLocale = 'en' | 'vi';

export const PRESET_IDS = {
  slopDetect: 'preset.slop-detect',
  translate: 'preset.translate',
  explain: 'preset.explain',
  grammar: 'preset.grammar',
  writePost: 'preset.write-post',
  memorize: 'preset.memorize',
  sidePanel: 'preset.side-panel',
} as const;

const PRESET_ID_SET: ReadonlySet<string> = new Set(Object.values(PRESET_IDS));
export const isPresetId = (id: string): boolean => PRESET_ID_SET.has(id);

type Copy = Record<PresetLocale, string>;
const pick = (locale: PresetLocale, copy: Copy): string => copy[locale];

/**
 * Slop Detect conditions. Each is one judgement a yes/no model can make from the text alone:
 * nothing to count, measure or compare.
 */
const SLOP_RULES: { weight: 'low' | 'medium' | 'high'; text: Copy }[] = [
  {
    weight: 'medium',
    text: {
      en: 'Opens with a generic, clichéd hook instead of a specific point.',
      vi: 'Mở bài bằng câu dẫn sáo rỗng, chung chung thay vì đi vào một ý cụ thể.',
    },
  },
  {
    weight: 'medium',
    text: {
      en: 'Uses emoji as decorative bullet markers or section headers in a templated way.',
      vi: 'Dùng emoji làm gạch đầu dòng hoặc tiêu đề mục theo kiểu khuôn mẫu.',
    },
  },
  {
    weight: 'high',
    text: {
      en: 'Repeats the same formulaic sentence pattern, such as stacked parallel phrases or "not X, but Y" contrasts.',
      vi: 'Lặp lại cùng một khuôn câu công thức, ví dụ chuỗi vế song song hoặc kiểu "không phải X, mà là Y".',
    },
  },
  {
    weight: 'high',
    text: {
      en: 'Makes broad claims without concrete evidence, named examples or first-hand experience.',
      vi: 'Đưa ra nhận định chung chung mà không có dẫn chứng cụ thể, ví dụ có tên hay trải nghiệm thật.',
    },
  },
  {
    weight: 'medium',
    text: {
      en: 'Ends with an engagement-bait question or call to action that does not follow from the content.',
      vi: 'Kết bài bằng câu hỏi câu tương tác hoặc lời kêu gọi hành động không ăn nhập với nội dung.',
    },
  },
  {
    weight: 'medium',
    text: {
      en: 'Uses inflated buzzwords and filler phrases where plain words would do.',
      vi: 'Dùng từ ngữ đao to búa lớn và cụm từ đệm sáo mòn ở chỗ lời lẽ bình thường là đủ.',
    },
  },
  {
    weight: 'low',
    text: {
      en: 'Reads as impersonal: no individual voice, opinion or detail that only the author would know.',
      vi: 'Đọc lên thấy vô hồn: không có giọng riêng, quan điểm riêng hay chi tiết chỉ người viết mới biết.',
    },
  },
];

const LANGUAGES = ['English', 'Vietnamese', 'Chinese (Simplified)', 'Japanese', 'Korean', 'French', 'German', 'Spanish'];

function presets(locale: PresetLocale): CustomActionInput[] {
  const t = (en: string, vi: string) => pick(locale, { en, vi });
  return [
    {
      id: PRESET_IDS.slopDetect,
      name: 'Slop Detect',
      icon: 'shield',
      pinned: true,
      triggers: ['selection', 'element'],
      context: { selection: true, elementSummary: true },
      execution: {
        kind: 'policy_decision',
        rules: SLOP_RULES.map((rule, index) => ({ id: `r${index + 1}`, text: pick(locale, rule.text), weight: rule.weight })),
        scoreRubric: [t('Clean / Human', 'Sạch / Người viết'), t('Mildly AI-assisted', 'Có AI hỗ trợ nhẹ'), t('Likely AI Slop', 'Nhiều khả năng là AI slop'), t('Pure AI Slop', 'AI slop hoàn toàn')],
        verdicts: [
          { maxPercent: 30, label: t('Clean', 'Sạch'), icon: 'check', tone: 'success' },
          { maxPercent: 65, label: t('Mixed', 'Pha trộn'), icon: 'warning', tone: 'warning' },
          { maxPercent: 100, label: 'AI Slop', icon: 'robot', tone: 'danger' },
        ],
        metricLabel: 'AI Slop',
      },
      output: 'badge',
    },
    {
      id: PRESET_IDS.translate,
      name: t('Translate', 'Dịch'),
      icon: 'translate',
      triggers: ['selection', 'element'],
      context: { selection: true, elementSummary: true },
      execution: {
        kind: 'quick_generate',
        promptTemplate: 'Translate the text into {{param.lang}}. Keep the meaning and tone. Return only the translation.',
        modelTier: 'fast',
        params: [{ key: 'lang', label: t('Target language', 'Ngôn ngữ đích'), options: LANGUAGES, default: t('English', 'Vietnamese') }],
      },
      output: 'popover',
    },
    {
      id: PRESET_IDS.explain,
      name: t('Explain', 'Giải thích'),
      icon: 'lightbulb',
      triggers: ['selection', 'element'],
      context: { selection: true, surroundingText: true, elementSummary: true, pageMeta: true },
      execution: {
        kind: 'quick_generate',
        promptTemplate: t(
          'Explain the content in plain language. Be short and concrete, and define any jargon.',
          'Giải thích nội dung bằng lời lẽ dễ hiểu, bằng tiếng Việt. Ngắn gọn, cụ thể và giải nghĩa các thuật ngữ.',
        ),
        modelTier: 'fast',
      },
      output: 'popover',
    },
    {
      id: PRESET_IDS.grammar,
      name: t('Grammar Check & Polish', 'Sửa ngữ pháp & trau chuốt'),
      icon: 'check',
      triggers: ['editable', 'selection'],
      context: { selection: true, inputField: true },
      execution: {
        kind: 'quick_generate',
        promptTemplate: 'Fix grammar, spelling and punctuation in the text and polish the wording. Keep its meaning, tone and language. Return only the corrected text.',
        modelTier: 'fast',
      },
      output: 'replace_selection',
    },
    {
      id: PRESET_IDS.writePost,
      name: t('Write a post', 'Viết bài đăng'),
      icon: 'megaphone',
      triggers: ['selection', 'element', 'media', 'page'],
      context: { selection: true, elementSummary: true, mediaUrls: true, pageMeta: true },
      execution: {
        kind: 'quick_generate',
        promptTemplate: t(
          'Write a post for {{param.platform}} based on the content. Match the format and length that platform expects, and mention the attached media where it helps.',
          'Viết một bài đăng cho {{param.platform}} bằng tiếng Việt dựa trên nội dung. Theo đúng định dạng và độ dài quen thuộc của nền tảng đó, và nhắc tới media đính kèm khi phù hợp.',
        ),
        modelTier: 'balanced',
        params: [{ key: 'platform', label: t('Platform', 'Nền tảng'), options: ['X', 'LinkedIn', 'Facebook', 'Blog'], default: 'X' }],
      },
      output: 'popover',
    },
    {
      id: PRESET_IDS.memorize,
      name: t('Memorize', 'Ghi nhớ'),
      icon: 'bookmark',
      triggers: ['selection', 'element', 'page'],
      context: { selection: true, elementSummary: true, pageMeta: true },
      execution: { kind: 'memorize' },
      output: 'toast',
    },
    {
      id: PRESET_IDS.sidePanel,
      name: t('Ask in Side Panel', 'Hỏi trong Side Panel'),
      icon: 'panel',
      triggers: ['selection'],
      context: { selection: true, pageMeta: true },
      execution: { kind: 'agent', promptTemplate: '', openSidePanel: true },
      output: 'sidepanel',
    },
  ];
}

/** The built-in actions for a language, in their default order. Every one passes the schema (checked by a test). */
export function builtInQuickActions(locale: PresetLocale): CustomAction[] {
  return presets(locale).map((preset, order) => customActionSchema.parse({ ...preset, order }));
}
