/**
 * 测试用书包 fixture（VAN-239）。
 *
 * 与三本示范书包无关：这里只提供最小、稳定、可覆盖三种题型的书包，
 * 供 app-meta / 驱动 / 计数类测试复用。
 */

/** 构造一个含 2 章、3 题（三种题型）、1 卡、1 灵感、1 情景的最小合法书包。 */
export function buildPackFixture(packId = 'fixture-pack'): unknown {
  return {
    schemaVersion: '1.0',
    packId,
    packVersion: 1,
    book: {
      title: '测试书包',
      author: '测试作者',
      kind: 'methodology',
      subtitle: '用于单测',
      summary: '一个最小合法书包。',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    },
    chapters: [
      {
        id: 'fx-ch-1',
        index: 0,
        title: '第一章 提问',
        paragraphs: ['先写三个问题再开始读。', '复述不顺的地方就是理解的缺口。'],
      },
      {
        id: 'fx-ch-2',
        index: 1,
        title: '第二章 卡片',
        paragraphs: ['一张卡片只写一个想法。', '卡片要配一条原文证据。'],
      },
    ],
    knowledgeCards: [
      {
        id: 'fx-card-1',
        title: '三分钟预读',
        frontTrigger: '拿起一本新书时',
        backInsight: '先写下三个问题，再开始读正文。',
        commonPitfall: '从第一页开始逐字读。',
        actionStep: '今晚选一本书写下三个问题。',
        chapterIndex: 0,
        evidenceQuote: '先写三个问题再开始读。',
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: ['fx-q-1'],
      },
    ],
    questions: [
      {
        id: 'fx-q-1',
        type: 'single_choice',
        prompt: '预读阶段建议写下几个问题？',
        options: ['甲', '乙'],
        correctOptionIndex: 0,
        referenceAnswer: '三个问题。',
        explanation: '原文明确写三个问题。',
        evidenceQuote: '先写三个问题再开始读。',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'fx-q-2',
        type: 'true_false',
        prompt: '复述不顺说明理解已经到位。',
        correctAnswer: false,
        referenceAnswer: '错误。复述不顺说明理解还没到位。',
        explanation: '原文写复述不顺就是理解的缺口。',
        evidenceQuote: '复述不顺的地方就是理解的缺口。',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 1 },
      },
      {
        id: 'fx-q-3',
        type: 'subjective',
        prompt: '请说明一张卡片为什么要配原文证据。',
        rubric: ['要点'],
        referenceAnswer: '证据能指回原书，避免把情绪当洞见。',
        explanation: '证据是卡片可检验的基础。',
        evidenceQuote: '卡片要配一条原文证据。',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 1 },
      },
    ],
    inspirations: [
      {
        id: 'fx-insp-1',
        quote: '一张卡片只写一个想法。',
        note: '卡片越小越好组合。',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [
      {
        id: 'fx-rp-1',
        title: '劝自己预读',
        context: '你正准备直接翻开正文。',
        opponentOpening: '先读吧，问题读完再想。',
        goal: '三轮内让对方同意先写三个问题。',
        rubric: ['要点'],
        relatedCardId: 'fx-card-1',
      },
    ],
  };
}

/** 合成多书测试夹具的固定 bookId（仅用于 __tests__，绝不打进生产包）。 */
export const TEST_MULTI_BOOK_IDS = {
  alpha: 'test-book-alpha',
  beta: 'test-book-beta',
  gamma: 'test-book-gamma',
} as const;

interface SyntheticBookSpec {
  readonly packId: string;
  readonly tag: string;
  readonly title: string;
  readonly author: string;
  readonly kind: 'literary' | 'methodology';
  readonly hue: 'orange' | 'plum' | 'leaf';
  readonly motif: 'overlapping_discs' | 'compass_star' | 'stacked_bars';
  readonly cardTitles: readonly [string, string];
  readonly scenarioTitles: readonly [string, string];
  readonly paragraphs: readonly [readonly string[], readonly string[]];
}

function buildSyntheticBookPack(spec: SyntheticBookSpec): unknown {
  const [p0, p1] = spec.paragraphs;
  return {
    schemaVersion: '1.0',
    packId: spec.packId,
    packVersion: 1,
    book: {
      title: spec.title,
      author: spec.author,
      kind: spec.kind,
      subtitle: '多书测试合成夹具',
      summary: `${spec.title}用于隔离测试多书练习、对练与复习逻辑。`,
      cover: { hue: spec.hue, motif: spec.motif },
    },
    chapters: [
      {
        id: `${spec.tag}-ch-0`,
        index: 0,
        title: `${spec.title} 第一章`,
        paragraphs: [...p0],
      },
      {
        id: `${spec.tag}-ch-1`,
        index: 1,
        title: `${spec.title} 第二章`,
        paragraphs: [...p1],
      },
    ],
    knowledgeCards: [
      {
        id: `card-${spec.tag}-layer`,
        title: spec.cardTitles[0],
        frontTrigger: `遇到${spec.title}的第一类场景时`,
        backInsight: p0[0],
        commonPitfall: '只凭第一印象仓促判断。',
        actionStep: '先回到原文确认一条关键证据。',
        chapterIndex: 0,
        evidenceQuote: p0[0],
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: [`q-${spec.tag}-04`, `q-${spec.tag}-06`],
      },
      {
        id: `card-${spec.tag}-second`,
        title: spec.cardTitles[1],
        frontTrigger: `复盘${spec.title}的第二类问题时`,
        backInsight: p1[0],
        commonPitfall: '把结论记成口号，忘了适用条件。',
        actionStep: '写下一句反例来检验自己的理解。',
        chapterIndex: 1,
        evidenceQuote: p1[0],
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
        relatedQuestionIds: [`q-${spec.tag}-01`],
      },
    ],
    questions: [
      {
        id: `q-${spec.tag}-01`,
        type: 'single_choice',
        prompt: `${spec.title}第一章第一段强调了什么？`,
        options: ['只看标题跳过正文', '先核对关键事实', '立即下定结论'],
        correctOptionIndex: 1,
        referenceAnswer: p0[0],
        explanation: '第一章第一段明确指出要核对依据。',
        evidenceQuote: p0[0],
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: `q-${spec.tag}-02`,
        type: 'single_choice',
        prompt: `${spec.title}第一章第二段推荐的做法是什么？`,
        options: ['把问题拆成可验证的步骤', '忽视对方的表达', '避免做任何记录'],
        correctOptionIndex: 0,
        referenceAnswer: p0[1],
        explanation: '原文建议先拆解再行动。',
        evidenceQuote: p0[1],
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 1 },
      },
      {
        id: `q-${spec.tag}-03`,
        type: 'true_false',
        prompt: `${spec.title}主张无需复述即可认定已经掌握。`,
        correctAnswer: false,
        referenceAnswer: '错误。必须通过复述或练习检验理解。',
        explanation: '第一章第三段强调复述检验缺口。',
        evidenceQuote: p0[2],
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 2 },
      },
      {
        id: `q-${spec.tag}-04`,
        type: 'true_false',
        prompt: `${spec.title}认为把想法写下来有助于理清思路。`,
        correctAnswer: true,
        referenceAnswer: '正确。写下来能让隐含前提显形。',
        explanation: '第二章第一段支持书写整理。',
        evidenceQuote: p1[0],
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
      },
      {
        id: `q-${spec.tag}-05`,
        type: 'subjective',
        prompt: `请结合${spec.title}说明如何避免只记口号不落地。`,
        rubric: ['点明具体问题', '给出可执行一步'],
        referenceAnswer: p1[1],
        explanation: '结合原文证据与最小行动即可。',
        evidenceQuote: p1[1],
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 1 },
      },
      {
        id: `q-${spec.tag}-06`,
        type: 'single_choice',
        prompt: `${spec.title}第二章第三段提醒我们关注什么？`,
        options: ['只追求阅读速度', '用反馈迭代下一步', '忽略历史记录'],
        correctOptionIndex: 1,
        referenceAnswer: p1[2],
        explanation: '第二章第三段强调及时反馈与迭代。',
        evidenceQuote: p1[2],
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 2 },
      },
    ],
    inspirations: [
      {
        id: `insp-${spec.tag}-1`,
        quote: p0[0],
        note: '先回到事实，再谈判断。',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: `insp-${spec.tag}-2`,
        quote: p1[0],
        note: '写下来之后才容易发现盲点。',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [
      {
        id: `rp-${spec.tag}-1`,
        title: spec.scenarioTitles[0],
        context: `你在${spec.title}的练习场景中面对持保留意见的同伴。`,
        opponentOpening: '我觉得这么做太麻烦了，直接跳过吧。',
        goal: '三轮内让对方同意先做一次最小尝试。',
        rubric: ['先回应顾虑', '提出最小一步'],
        relatedCardId: `card-${spec.tag}-layer`,
      },
      {
        id: `rp-${spec.tag}-2`,
        title: spec.scenarioTitles[1],
        context: `你需要复盘${spec.title}里的一次误解。`,
        opponentOpening: '上次明明已经说过了，怎么还是没做好？',
        goal: '把情绪拉回事实，并约定下一次检查点。',
        rubric: ['复述共同目标', '明确检查点'],
        relatedCardId: `card-${spec.tag}-second`,
      },
    ],
  };
}

/** 构造 3 本纯合成测试书包（共 6 卡 / 18 题 / 6 灵感 / 6 剧本）。 */
export function buildMultiBookTestPacks(): readonly unknown[] {
  return [
    buildSyntheticBookPack({
      packId: TEST_MULTI_BOOK_IDS.alpha,
      tag: 'alpha',
      title: '示例书甲',
      author: '测试作者甲',
      kind: 'literary',
      hue: 'orange',
      motif: 'overlapping_discs',
      cardTitles: ['先看事实', '写下反例'],
      scenarioTitles: ['劝同伴留一步', '复盘一次分歧'],
      paragraphs: [
        [
          '判断之前先核对一条可验证的事实。',
          '把大目标拆成今天能完成的最小步骤。',
          '觉得懂了却说不清，正是理解缺口所在。',
        ],
        [
          '把模糊的想法写成一句完整陈述。',
          '用真实案例校验原则，不要空背口号。',
          '每次行动后留一条简短反馈以便调整。',
        ],
      ],
    }),
    buildSyntheticBookPack({
      packId: TEST_MULTI_BOOK_IDS.beta,
      tag: 'beta',
      title: '示例书乙',
      author: '测试作者乙',
      kind: 'literary',
      hue: 'plum',
      motif: 'compass_star',
      cardTitles: ['听见前提', '留出停顿'],
      scenarioTitles: ['月台告别练习', '重新约定目标'],
      paragraphs: [
        [
          '对话卡住时先核对双方看见的共同事实。',
          '把复杂争论拆成几个可以逐一确认的小问题。',
          '合上笔记复述一遍，就能暴露遗漏之处。',
        ],
        [
          '把自己的假设写下来，才能区分事实与猜测。',
          '落地的关键是选一个当天就能做的小动作。',
          '根据对方反馈微调表达，比反复说教更有效。',
        ],
      ],
    }),
    buildSyntheticBookPack({
      packId: TEST_MULTI_BOOK_IDS.gamma,
      tag: 'gamma',
      title: '示例书丙',
      author: '测试作者丙',
      kind: 'methodology',
      hue: 'leaf',
      motif: 'stacked_bars',
      cardTitles: ['分层阅读', '卡片联结'],
      scenarioTitles: ['启动主动预读', '梳理卡片冲突'],
      paragraphs: [
        [
          '阅读前先确认作者想解决的核心问题。',
          '把章节框架拆成清晰的检查步骤再精读。',
          '只有自己能讲清楚，才算真正读进去了。',
        ],
        [
          '写下来能迫使脑海里的模糊印象变得具体。',
          '把每张卡片落到一个本周可执行的动作上。',
          '通过复习反馈不断修正卡片里的表述。',
        ],
      ],
    }),
  ];
}
