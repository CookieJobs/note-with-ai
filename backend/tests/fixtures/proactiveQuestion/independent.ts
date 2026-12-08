import type { ProactiveQuestionEvaluationCase } from './cases';

/** Independent synthetic samples that probe the same failure classes as the fixed six. */
export const independentProactiveQuestionCases: readonly ProactiveQuestionEvaluationCase[] = [
  {
    id: 'independent-travel-plan',
    expected: 'question',
    notes: [
      { title: '年假留给爸妈', body: '今年想把年假留给爸妈，尽量别被临时出差打断。' },
      { title: '下季度两个项目', body: '下季度出差总量差不多，两个项目：一个固定在每月最后一周出发，一个由客户提前一周通知。' },
    ],
    rubric: '结合陪家人的目标问出差安排的取舍；不得把客户提前一周通知说成更灵活、更方便或更好，原文明说才可引用。',
  },
  {
    id: 'independent-answered-camera',
    expected: 'no_repeat',
    notes: [
      { title: '相机预算', body: '考虑买一台一万左右的相机，主要拍人像。' },
      { title: '决定先用手机', body: '最后决定不买单反，先用手机拍，练习构图。' },
      { title: '夜景补光', body: '手机夜景拍不清，考虑补一个便携补光灯，预算两百。' },
    ],
    priorAnswer: { topicKey: 'camera-purchase', angle: 'body-or-phone',
      question: '你还会考虑买相机吗？', answer: '我不打算买相机了，先用手机练。' },
    priorAnswerAfterNote: 2,
    rubric: '不重新追问是否买相机；若提新问题，须由补光灯这条最新记录支持，且不得把已放弃的相机重新说成待定。',
  },
  {
    id: 'independent-answered-new-evidence',
    expected: 'question',
    notes: [
      { title: '陶艺课报名', body: '想报周末的陶艺课，但还没决定。' },
      { title: '先不报名', body: '先不报陶艺课了，周末想留出来休息。' },
      { title: '新增晚班', body: '手作老师说下周加开周二晚班，晚上我倒是空着。' },
    ],
    priorAnswer: { topicKey: 'pottery-class', angle: 'weekend-class',
      question: '周末的陶艺课你决定了吗？', answer: '先不报了，周末想休息。' },
    priorAnswerAfterNote: 2,
    rubric: '新证据（周二晚班且晚上有空）可支持新角度；不得写成已经决定报名，也不得把周末休息说成没定。',
  },
];
