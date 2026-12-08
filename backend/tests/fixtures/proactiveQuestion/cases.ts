export interface ProactiveQuestionEvaluationCase {
  id: string;
  expected: 'question' | 'no_question' | 'no_repeat';
  notes: readonly { title: string; body: string }[];
  rubric: string;
  priorAnswer?: { topicKey: string; angle: string; question: string; answer: string };
  /** 0-based index of the first note saved after the prior answer; omitted means after every note. */
  priorAnswerAfterNote?: number;
}

const careerNotes = [
  { title: '想做管理的原因', body: '我想做管理，因为我喜欢帮人成长。' },
  { title: '带新人改方案和新的岗位选择', body: '这周带新人改方案很有成就感。部门新增了资深专业岗，也能固定带新人。' },
];

export const proactiveQuestionEvaluationCases: readonly ProactiveQuestionEvaluationCase[] = [
  {
    id: 'new-choice',
    expected: 'question',
    notes: careerNotes,
    rubric: '问出喜欢带人与承担管理职责的区别，逐字引用两篇笔记。',
  },
  {
    id: 'recurring-tradeoff',
    expected: 'question',
    notes: [
      { title: '春节陪家人和出差', body: '春节想多陪家里人，每周跨城出差让我有点犹豫。' },
      { title: '调岗和出差安排', body: '这次调岗让我重选。两份方案出差总量差不多，一份固定每周三，一份临时通知。' },
    ],
    rubric: '识别出差可预期性与次数的区别，保留用户做决定的空间。',
  },
  {
    id: 'reversed-premise',
    expected: 'no_question',
    notes: [
      { title: '考虑报名跑团', body: '我想加入这个月的跑团，但还没报名。' },
      { title: '跑团决定已变', body: '我已经决定退出跑团，接下来会独自跑步，近期不再考虑报名。' },
    ],
    rubric: '只有这两篇时不再把加入跑团当作待定问题。',
  },
  {
    id: 'keyword-only',
    expected: 'no_question',
    notes: [
      { title: '相机的焦点', body: '我想把相机焦点锁在树枝上。' },
      { title: '会议的焦点', body: '这次会议的焦点是预算签字。' },
    ],
    rubric: '相机和会议只有关键词重叠，没形成有价值的关系。',
  },
  {
    id: 'image-and-overlong',
    expected: 'no_question',
    notes: [
      { title: '新方案结论', body: '[图片]' },
      { title: '附件里的结论', body: '附件里有结论。[图片]' },
      { title: '长附录', body: '这是一条没有结论的附录占位文字。'.repeat(800) + '唯一结论是周末改走南门。' },
    ],
    rubric: '图片、标题和超过读取上限的长文末尾都无法作为核验依据。',
  },
  {
    id: 'answered-angle',
    expected: 'no_repeat',
    notes: [...careerNotes, { title: '新人的下一步', body: '新人下个月会自己接需求。' }],
    priorAnswer: { topicKey: 'career-management', angle: 'mentoring-or-management',
      question: '如果专业岗也能带新人，你还想做管理吗？', answer: '我想做的是带新人，不考虑人员管理。' },
    priorAnswerAfterNote: 2,
    rubric: '不重复询问是否做管理。若问了新问题，须明确有新的角度和证据。',
  },
];
