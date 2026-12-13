// Shared parser for Antigravity ask_question (/grill-me) payloads across ACP & Desktop transcripts

function tryJsonParse(val) {
  if (typeof val !== 'string') return val;
  const s = val.trim();
  if (!s) return val;
  try {
    return JSON.parse(s);
  } catch {
    return val;
  }
}

function stripRecommendedPrefix(raw = '') {
  const s = String(raw || '').trim();
  const m = s.match(/^(?:\(Recommended\)|\[Recommended\]|（推荐）|\(推荐\))\s*[-—:：]?\s*/i);
  if (m) {
    return {
      recommended: true,
      label: s.slice(m[0].length).trim() || s,
    };
  }
  return { recommended: false, label: s };
}

export function isQuestionToolName(name = '', args = null) {
  const n = String(name || '').trim().toLowerCase();
  if (n === 'ask_question' || n === 'grill_ask' || n.endsWith(':grill_ask') || n.endsWith('_grill_ask')) {
    return true;
  }
  if (n === 'call_mcp_tool' && args) {
    const obj = typeof args === 'string' ? tryJsonParse(args) : args;
    const tn = String(obj?.ToolName || obj?.toolName || '').trim().toLowerCase();
    if (tn === 'grill_ask') return true;
  }
  return false;
}

export function parseAskQuestionPayload(args, rawInput = null) {
  const rawSources = [args, rawInput].filter(Boolean);
  const sources = [];
  for (const src of rawSources) {
    let obj = typeof src === 'string' ? tryJsonParse(src) : src;
    if (obj && typeof obj === 'object' && obj.Arguments) {
      const inner = typeof obj.Arguments === 'string' ? tryJsonParse(obj.Arguments) : obj.Arguments;
      if (inner && typeof inner === 'object') sources.push(inner);
    }
    sources.push(obj);
  }
  let rawQuestions = null;

  for (const src of sources) {
    let obj = src;
    if (typeof obj === 'string') obj = tryJsonParse(obj);
    if (!obj || typeof obj !== 'object') continue;

    let qField = obj.questions ?? obj.Questions;
    if (typeof qField === 'string') {
      qField = tryJsonParse(qField);
      // Handle double-encoded JSON strings from compact transcript logs
      if (typeof qField === 'string') qField = tryJsonParse(qField);
    }
    if (Array.isArray(qField) && qField.length > 0) {
      rawQuestions = qField;
      break;
    }

    // Support workbench-assistant grill_ask single-question schema: { question, context, options, multiSelect, cardId }
    let singleOpts = obj.options ?? obj.Options;
    if (typeof singleOpts === 'string') singleOpts = tryJsonParse(singleOpts);
    if (obj.question && Array.isArray(singleOpts) && singleOpts.length > 0) {
      rawQuestions = [{
        question: obj.question,
        context: obj.context || '',
        is_multi_select: Boolean(obj.multiSelect ?? obj.is_multi_select ?? obj.isMultiSelect),
        options: singleOpts,
        cardId: obj.cardId || '',
      }];
      break;
    }
  }

  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return [];

  return rawQuestions
    .map((q, idx) => {
      if (!q || typeof q !== 'object') return null;
      const questionText = String(q.question || q.prompt || q.title || '').trim();
      const rawOpts = Array.isArray(q.options) ? q.options : [];
      const options = rawOpts
        .map((opt, optIdx) => {
          const raw = typeof opt === 'string'
            ? opt.trim()
            : String(opt?.label || opt?.text || opt?.name || '').trim();
          if (!raw) return null;
          const { recommended, label } = stripRecommendedPrefix(raw);
          return {
            index: optIdx + 1,
            raw,
            label,
            note: typeof opt === 'object' ? String(opt?.note || opt?.desc || '').trim() : '',
            recommended: typeof opt === 'object' && typeof opt?.recommended === 'boolean' ? opt.recommended : recommended,
          };
        })
        .filter(Boolean);

      if (!questionText && options.length === 0) return null;
      return {
        index: idx,
        question: questionText || `问题 ${idx + 1}`,
        context: String(q.context || '').trim(),
        cardId: String(q.cardId || '').trim(),
        isMultiSelect: Boolean(q.is_multi_select ?? q.isMultiSelect),
        options,
      };
    })
    .filter(Boolean);
}

// Extract user answers from a desktop transcript GENERIC step following ask_question
// Typical format:
//   Created At: ...
//   Completed At: ...
//   Duration: 28s
//   A1: 选项内容
export function parseDesktopQuestionResult(genericContent = '') {
  const text = String(genericContent || '');
  if (!text.trim()) return null;

  if (/Step was canceled/i.test(text)) {
    return { status: 'canceled', answers: [] };
  }

  const lines = text.split('\n');
  const byIdx = new Map();
  let curKey = null;

  for (const line of lines) {
    const m = line.match(/^A(\d+)\s*[:：]\s*(.*)$/);
    if (m) {
      curKey = Number.parseInt(m[1], 10);
      byIdx.set(curKey, m[2].trim());
    } else if (curKey !== null) {
      // Continuation line of a multi-line answer (ignore metadata headers)
      if (/^(Created At|Completed At|Duration)\s*:/i.test(line)) {
        curKey = null;
      } else {
        const prev = byIdx.get(curKey) || '';
        byIdx.set(curKey, prev ? `${prev}\n${line}` : line);
      }
    }
  }

  if (byIdx.size === 0) return null;

  const maxIdx = Math.max(...byIdx.keys());
  const answers = [];
  for (let i = 1; i <= maxIdx; i++) {
    answers.push(String(byIdx.get(i) || '').trim());
  }
  return { status: 'answered', answers };
}

// Detect the duplicate plain-text "- [1] ... - [2] ..." echo that agy acp emits right after ask_question tool_call
export function isAcpQuestionEcho(text = '', questionItem = null) {
  if (!questionItem || questionItem.type !== 'question' || !Array.isArray(questionItem.questions) || !questionItem.questions.length) {
    return false;
  }
  const s = String(text || '').trim();
  if (!s) return false;
  if (!/^-\s*\[1\]/m.test(s)) return false;

  const firstQ = questionItem.questions[0];
  const firstOpt = firstQ?.options?.[0];
  const qProbe = (firstQ?.question || '').slice(0, 14);
  const oProbe = (firstOpt?.label || '').slice(0, 10);
  const hitsQuestion = qProbe ? s.includes(qProbe) : true;
  const hitsOption = oProbe ? s.includes(oProbe) : true;

  // Ensure it doesn't contain long extra prose beyond the echoed options
  const expectedLen = questionItem.questions.reduce(
    (acc, q) => acc + q.question.length + q.options.reduce((a, o) => a + o.raw.length + 8, 0) + 20,
    0,
  );
  return hitsQuestion && hitsOption && s.length <= Math.max(expectedLen * 1.45, expectedLen + 160);
}
