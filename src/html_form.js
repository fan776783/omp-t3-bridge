'use strict';

// Traverse inert nodes only. A form action, resource URL or script from the
// model must never be opened or executed by the bridge.
const ignored = new Set(['script', 'style', 'template', 'noscript', 'button', 'datalist']);
const controls = new Set(['input', 'textarea', 'select']);
const skipTypes = new Set(['button', 'hidden', 'file', 'image', 'submit', 'reset']);
const collapse = text => text.replace(/\s+/g, ' ').trim();
const attr = (node, key) => node.attrs?.find(a => a.name === key)?.value;
const has = (node, key) => attr(node, key) !== undefined;

function* walk(root, skip = () => false) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (ignored.has(node.tagName) || skip(node)) continue;
    yield node;
    const children = node.childNodes || [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
}

function textOf(root, raw = false) {
  const parts = [];
  for (const node of walk(root, n => n !== root && (controls.has(n.tagName) || has(n, 'hidden')))) {
    if (node.nodeName === '#text') parts.push(node.value);
    if (node.tagName === 'br') parts.push(' ');
    if (node.tagName === 'img' && attr(node, 'alt')) parts.push(' [' + attr(node, 'alt') + '] ');
  }
  return raw ? parts.join('') : collapse(parts.join(''));
}

// Keep supporting text local to its question. In particular, never repeat
// the entire form (including other questions) on every T3 card.
function nearbyText(node, parent, step) {
  if (!parent?.childNodes) return '';
  const siblings = parent.childNodes;
  for (let i = siblings.indexOf(node) + step; i >= 0 && i < siblings.length; i += step) {
    const sibling = siblings[i];
    if (sibling.nodeName === '#comment' || sibling.tagName === 'br') continue;
    if (sibling.nodeName === '#text') {
      if (!sibling.value.trim()) continue;
      return collapse(sibling.value);
    }
    if (step < 0 && ['p', 'small', 'h2', 'h3', 'h4'].includes(sibling.tagName) &&
        !has(sibling, 'hidden') && ![...walk(sibling)].some(n => controls.has(n.tagName))) {
      return textOf(sibling);
    }
    break;
  }
  return '';
}

function closest(node, tag, root) {
  for (let p = node.parentNode; p && p !== root; p = p.parentNode) {
    if (p.tagName === tag) return p;
  }
}

function selectOptions(node) {
  const choices = [];
  for (const opt of walk(node, n => n !== node && (has(n, 'disabled') || has(n, 'hidden')))) {
    if (opt.tagName !== 'option') continue;
    const text = textOf(opt);
    const value = attr(opt, 'value') ?? text;
    choices.push({ label: attr(opt, 'label') || text || value, value, checked: has(opt, 'selected') });
  }
  return choices;
}

// The RPC dialog accepts booleans keyed by card name. A skipped card has
// no key. Do not load images, interpret scripts or follow form actions.
function cardFields(decks) {
  const fields = [], names = new Set();
  for (const deck of decks) {
    const yes = collapse(attr(deck, 'yes') || '') || 'Yes';
    const no = collapse(attr(deck, 'no') || '') || 'No';
    const intro = nearbyText(deck, deck.parentNode, -1);
    for (const card of walk(deck, n => has(n, 'disabled') || has(n, 'hidden'))) {
      if (card.tagName !== 'card') continue;
      const name = attr(card, 'name');
      if (!name || names.has(name)) throw new Error('Missing or duplicate card name');
      names.add(name);
      const parts = card.childNodes.map(node => textOf(node)).filter(Boolean);
      fields.push({ name, type: 'card', label: parts.join('\n') || name,
        description: !fields.length && intro || undefined,
        choices: [{ label: yes, value: true }, { label: no, value: false }, { label: '跳过', value: undefined }] });
    }
  }
  return fields;
}

function parseForm(html) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('Missing form HTML');
  // Most Pi launches only probe providers and never see a form.
  const fragment = require('parse5').parseFragment(html);
  let root = fragment;
  for (const node of walk(fragment)) {
    if (node.tagName === 'form') { root = node; break; }
  }
  const labels = new Map();
  const byId = new Map();
  const referencedText = (node, key) => (attr(node, key) || '').split(/\s+/)
    .map(id => byId.get(id)).filter(Boolean).map(n => textOf(n)).join(' ');
  const fields = new Map();
  const nodes = [];
  const decks = [];
  for (const node of walk(root, n => has(n, 'disabled') || has(n, 'hidden'))) {
    if (node.tagName === 'booldeck') decks.push(node);
    if (attr(node, 'id')) byId.set(attr(node, 'id'), node);
    if (node.tagName === 'label' && attr(node, 'for')) labels.set(attr(node, 'for'), node);
    if (controls.has(node.tagName) && attr(node, 'name')?.trim()) nodes.push(node);
  }
  for (const node of nodes) {
    const name = attr(node, 'name');
    const type = node.tagName === 'input' ? (attr(node, 'type') || 'text').toLowerCase() : node.tagName;
    if (skipTypes.has(type)) continue;
    const group = type === 'radio' || type === 'checkbox';
    const previous = fields.get(name);
    if (previous && (!group || type !== previous.type)) continue;
    const wrapper = labels.get(attr(node, 'id')) || closest(node, 'label', root);
    const label = (wrapper && textOf(wrapper)) || referencedText(node, 'aria-labelledby') ||
      attr(node, 'aria-label') || (group && nearbyText(node, node.parentNode, 1));
    const fieldset = closest(node, 'fieldset', root);
    const legend = fieldset?.childNodes.find(n => n.tagName === 'legend' && !has(n, 'hidden'));
    const anchor = wrapper || node;
    const description = !previous && (referencedText(node, 'aria-describedby') ||
      (fieldset && referencedText(fieldset, 'aria-describedby')) ||
      nearbyText(anchor, anchor.parentNode, -1) || (fieldset && nearbyText(fieldset, fieldset.parentNode, -1)));
    const field = previous || {
      name, type, label: label || (legend && textOf(legend)) || name, legend: legend && textOf(legend),
      description: description || undefined,
      sensitive: type === 'password' || /\b(?:current-password|new-password|one-time-code)\b/i.test(attr(node, 'autocomplete') || ''),
      required: has(node, 'required'), placeholder: attr(node, 'placeholder'),
      min: attr(node, 'min'), max: attr(node, 'max'), step: attr(node, 'step'), pattern: attr(node, 'pattern'),
      minlength: attr(node, 'minlength'), maxlength: attr(node, 'maxlength'),
      value: type === 'textarea' ? textOf(node, true) : attr(node, 'value') ?? '',
      multiple: false, choices: []
    };
    if (group) {
      const value = attr(node, 'value') ?? 'on';
      field.choices.push({ label: label || value, value, checked: has(node, 'checked') });
      field.explicitDefault ||= has(node, 'checked');
      field.required ||= has(node, 'required');
      field.multiple = type === 'checkbox' && field.choices.length > 1;
      if (field.choices.length > 1) field.label = field.legend || name;
    } else if (type === 'select') {
      field.choices = selectOptions(node);
      field.explicitDefault = field.choices.some(c => c.checked);
      // OMP validates the submitted shape against the number of choices.
      // Even a multiple select with a single option expects a scalar.
      if (!field.choices.length && !field.required) continue;
      field.multiple = has(node, 'multiple') && field.choices.length > 1;
      if (!field.multiple && field.choices.length && !field.choices.some(c => c.checked)) {
        field.choices[0].checked = true;
      }
    }
    fields.set(name, field);
  }
  if (decks.length) {
    if (fields.size) throw new Error('Cannot mix cards with regular controls');
    return cardFields(decks);
  }
  return [...fields.values()];
}

module.exports = { parseForm };
