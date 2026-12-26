'use strict';

const { runInNewContext } = require('node:vm');
const { parseForm } = require('./html_form.js');
const OTHER = '其他（自行输入）';
const cancelled = { result: { cancelled: true } };
const pageSize = 8;
const confirm = '确认选择';
const nextPage = '下一页 →';
const prevPage = '← 上一页';
const all = '全选常规选项';
const clear = '清空选择';

function validate(field, value) {
  const empty = value === undefined || value.length === 0;
  if (empty) return field.required ? '此项必填' : null;
  if (Array.isArray(value)) return null;
  const { type, min, max, minlength, maxlength, pattern } = field;
  if (type === 'number' || type === 'range') {
    if (!/^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) return '请输入数字';
    if (min && +value < +min) return '最小值为 ' + min;
    if (max && +value > +max) return '最大值为 ' + max;
    if (Number.isFinite(+field.step) && +field.step > 0) {
      const origin = min || field.value || '0';
      const steps = (+value - +origin) / +field.step;
      if (Number.isFinite(steps) && Math.abs(steps - Math.round(steps)) > 1e-8) return '请按步长 ' + field.step + ' 输入';
    }
  }
  if (type === 'date') {
    const valid = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !d.startsWith('0000-') &&
      Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
    if (!valid(value)) return '请输入有效日期（YYYY-MM-DD）';
    if (valid(min) && value < min) return '最早日期为 ' + min;
    if (valid(max) && value > max) return '最晚日期为 ' + max;
  }
  if (minlength && value.length < +minlength) return '最少字符数为 ' + minlength;
  if (maxlength && value.length > +maxlength) return '最多字符数为 ' + maxlength;
  if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return '请输入有效邮箱地址';
  if (type === 'url' && !URL.canParse(value)) return '请输入完整网址';
  if (pattern !== undefined && typeof value === 'string') {
    // A model-supplied regex must not be able to stall the stdio pipeline.
    try {
      if (!runInNewContext('new RegExp("^(?:" + pattern + ")$", "u").test(value)',
        { pattern, value }, { timeout: 50 })) return '格式不符，请匹配 ' + pattern;
    } catch { return '无法验证格式'; }
  }
  return null;
}

function choicesFor(field) {
  const counts = new Map();
  for (const { label } of field.choices) counts.set(label, (counts.get(label) || 0) + 1);
  const used = new Set();
  const options = field.choices.map(choice => {
    const base = choice.label || '（空）';
    let label = counts.get(choice.label) > 1 ? base + ' (' + choice.value + ')' : base;
    if (used.has(label)) label += ' #' + (used.size + 1);
    while (used.has(label)) label += '#';
    used.add(label);
    return { ...choice, label };
  });
  if (options.length >= 2 && ['checkbox', 'radio'].includes(field.type) &&
      !options.some(o => /^(?:other|其他|其它)/i.test(o.label))) {
    options.push({ label: OTHER, other: true });
  }
  return options;
}

// ui.askDialog uses ordered option labels and a separate custom answer.
// Keep the original labels intact and never interpret extension text as HTML.
function extensionQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 256) throw new Error('Invalid dialog');
  return questions.map(q => {
    if (!q || typeof q.id !== 'string' || typeof q.question !== 'string' ||
        !Array.isArray(q.options) || q.options.length > 1024 ||
        (q.multi !== undefined && typeof q.multi !== 'boolean')) throw new Error('Invalid question');
    const description = [];
    const choices = q.options.map((o, i) => {
      if (typeof o?.label !== 'string' || !o.label.trim()) throw new Error('Invalid option');
      const label = o.label.trim();
      const hint = [o.description, o.preview].filter(t => typeof t === 'string' && t.trim()).join('\n');
      if (hint) description.push(label + '　' + hint);
      if (i === q.recommended) description.push('推荐选项　' + label);
      return { label, value: o.label, recommended: i === q.recommended };
    });
    if (choices.length) {
      let label = OTHER;
      while (choices.some(o => o.label === label)) label += '…';
      choices.push({ label, other: true });
    }
    return { name: q.id, type: 'ask', label: [typeof q.header === 'string' && q.header, q.question].filter(Boolean).join('\n'),
      sensitive: q.secret === true || q.password === true || q.masked === true,
      choices, description: description.join('\n'), multiple: choices.length > 0 && q.multi === true };
  });
}

class FormSession {
  constructor(request) {
    this.title = typeof request.title === 'string' ? request.title : '';
    this.answers = request.method === 'ask' ? [] : null;
    this.fields = this.answers ? extensionQuestions(request.questions) : parseForm(request.html);
    this.data = Object.create(null);
    this.index = 0;
    this.attempts = 0;
    this.other = null;
    this.ticked = null;
    this.page = 0;
  }

  next(error) {
    if (this.index === 0 && this.fields.some(field => field.sensitive)) {
      return { ...cancelled, notice: '此表单要求输入密码或验证码。T3 的 Pi 输入框无法保密，已取消。' };
    }
    if (!this.fields.length) return { question: { method: 'select', title: this.title || '继续', options: ['Continue'] } };
    const field = this.fields[this.index];
    if (!field) return { result: this.answers ? { answers: this.answers } : { data: this.data } };
    const options = this.options = choicesFor(field);
    const details = [error, this.title, field.label + (field.required ? ' *' : '')];
    if (field.description && ![this.title, field.label, field.placeholder].includes(field.description)) {
      details.push(field.description);
    }
    const defaults = options.filter(o => o.checked);
    if (field.explicitDefault && defaults.length && !this.other) {
      const labels = field.type === 'checkbox' && !field.multiple ? 'Yes' : defaults.map(o => o.label).join('、');
      details.push('默认选项　' + labels);
    }
    if (this.other) details.push(OTHER);
    const title = details.filter(Boolean).join('\n');
    if (this.other) return { question: { method: 'input', title } };
    if (field.type === 'checkbox' && !field.multiple) {
      return { question: { method: 'select', title, options: options[0].checked ? ['Yes', 'No'] : ['No', 'Yes'] } };
    }
    // Optional empty selects were discarded by the parser.
    if (field.type === 'select' && !options.length) return cancelled;
    if (field.multiple) return this.multiQuestion(title);
    if (options.length) {
      const rank = o => o.checked || o.recommended ? 1 : 0;
      const labels = options.slice().sort((a, b) => rank(b) - rank(a)).map(o => o.label);
      return { question: { method: 'select', title, options: labels } };
    }
    this.fallback = field.value;
    if (field.type === 'textarea') return { question: { method: 'editor', title, prefill: field.value, placeholder: field.placeholder } };
    const hint = field.value ? '\n留空使用 ' + field.value : '';
    return { question: { method: 'input', title: title + hint, placeholder: field.placeholder } };
  }

  multiQuestion(title) {
    const options = this.options;
    this.ticked ||= new Set(options.flatMap((o, i) => o.checked ? [i] : []));
    const start = this.page * pageSize;
    const pages = Math.ceil(options.length / pageSize);
    const rows = options.slice(start, start + pageSize).map((o, i) => (start + i + 1) + '. ' + o.label);
    const selected = [...this.ticked].sort((a, b) => a - b).map(i => i + 1);
    this.fallback = selected.join(',');
    this.buttons = new Map(rows.map((row, i) => [(this.ticked.has(start + i) ? '☑ ' : '☐ ') + row, start + i]));
    const actions = [...this.buttons.keys()];
    if (this.page > 0) actions.push(prevPage);
    if (this.page + 1 < pages) actions.push(nextPage);
    actions.push(confirm, all, clear);
    const hint = '点击选项逐一切换，再确认。也可直接输入编号，如 1,3。已选 ' + (this.fallback || '无');
    return { question: { method: 'select', options: actions,
      title: [title, ...(pages > 1 ? ['第 ' + (this.page + 1) + '/' + pages + ' 页'] : []), ...rows, hint].join('\n') } };
  }

  retry(message) {
    return ++this.attempts > 2 ? cancelled : this.next(message);
  }

  save(value, customInput) {
    const field = this.fields[this.index];
    const error = validate(field, value);
    if (error) return this.retry(error);
    if (this.answers) {
      const selectedOptions = [...new Set(value === undefined ? [] : [].concat(value))];
      const answer = { id: field.name, selectedOptions };
      if (customInput?.trim()) answer.customInput = customInput.trim();
      this.answers.push(answer);
    } else if (value !== undefined) this.data[field.name] = value;
    this.index++;
    this.other = null;
    this.ticked = null;
    this.page = 0;
    this.attempts = 0;
    return this.next();
  }

  answer({ cancelled: cancel, value }) {
    if (cancel || typeof value !== 'string') return cancelled;
    const field = this.fields[this.index];
    if (!field) return value === 'Continue' ? { result: { data: this.data } } : cancelled;
    if (this.other) {
      if (!value.trim()) return this.retry('请输入其他选项');
      if (this.answers) return this.save(this.other, value);
      return this.save(field.multiple ? [...this.other, value] : value);
    }
    if (field.type === 'checkbox' && !field.multiple) {
      if (!['Yes', 'No'].includes(value)) return this.retry('请选择 Yes 或 No');
      return this.save(value === 'Yes' ? this.options[0].value : undefined);
    }
    if (!this.options.length) return this.answers ? this.save(undefined, value) : this.save(value || this.fallback);
    let selected;
    if (field.multiple) {
      if (this.buttons.has(value)) {
        const i = this.buttons.get(value);
        if (!this.ticked.delete(i)) this.ticked.add(i);
        this.attempts = 0;
        return this.next();
      }
      if (value === nextPage && (this.page + 1) * pageSize < this.options.length) {
        this.page++;
        return this.next();
      }
      if (value === prevPage && this.page) {
        this.page--;
        return this.next();
      }
      if (value === clear || value === all) {
        this.ticked = new Set(this.options.flatMap((o, i) => value === all && !o.other ? [i] : []));
        return this.next();
      }
      const raw = value === confirm ? this.fallback : value.trim() || this.fallback;
      if (raw === '0' && !field.required) return this.save(undefined);
      const parts = raw ? raw.split(/[,，]/).map(s => s.trim()) : [];
      if (parts.some(s => !/^[1-9]\d*$/.test(s) || +s > this.options.length)) return this.retry('请输入有效编号');
      selected = [...new Set(parts)].map(s => this.options[Number(s) - 1]);
    } else {
      const option = this.options.find(o => o.label === value);
      // Pi's select card also has a free-text field. Only groups for which
      // OMP supports a custom answer may consume it. Match named choices
      // first so clicking a label never turns into an Other response.
      if (!option && this.options.some(o => o.other) && value.trim()) {
        return this.answers ? this.save(undefined, value) : this.save(value);
      }
      if (!option) return this.retry('请选择有效选项');
      selected = [option];
    }
    const values = selected.filter(o => !o.other).map(o => o.value);
    if (selected.some(o => o.other)) {
      this.other = values;
      this.attempts = 0;
      return this.next();
    }
    return this.save(field.multiple ? values : values[0]);
  }
}

module.exports = { FormSession, validate };
