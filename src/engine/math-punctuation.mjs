const hasClass = (node, name) => node?.type === 'element' && node.properties.className?.includes(name);
const span = (name, children) => ({ type: 'element', tagName: 'span', properties: { className: [name] }, children });

function visualMath(node) {
  // An inline notebook result can be a single formula in its own output span.
  const math = hasClass(node, 'jupyter-inline') && node.children.length === 1 ? node.children[0] : node;
  return hasClass(math, 'katex') && math.children.find(child => hasClass(child, 'katex-html'));
}

/** Keep directly adjacent prose punctuation on the line with inline KaTeX. */
export function rehypeMathPunctuation(locations) {
  return function join(parent) {
    if (!parent.children || hasClass(parent, 'katex') || hasClass(parent, 'katex-display')) return;
    for (const child of parent.children) join(child);
    const children = parent.children;
    const output = [];
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      const visual = visualMath(child);
      if (!visual) { output.push(child); continue; }
      const before = locations.textValue(output.at(-1)) ?? '';
      const after = locations.textValue(children[index + 1]) ?? '';
      const opening = before.match(/[([‘“'"]+$/u)?.[0];
      const closing = after.match(/^[,.;:!?…)\]’”'"-]+/u)?.[0];
      if (!opening && !closing) { output.push(child); continue; }

      const joined = [child];
      if (opening) {
        const [rest, punctuation] = locations.splitText(output.pop(), before.length - opening.length);
        if (rest) output.push(rest);
        joined.unshift(punctuation);
      }
      if (closing) {
        const [punctuation, rest] = locations.splitText(children[index + 1], closing.length);
        joined.push(punctuation);
        if (rest) children[index + 1] = rest;
        else index++;
      }
      // KaTeX allows wraps between base segments. Reinsert those opportunities
      // inside the no-wrap span without moving punctuation into aria-hidden HTML.
      visual.children = visual.children.flatMap((part, i, parts) =>
        hasClass(part, 'katex-base') && hasClass(parts[i - 1], 'katex-base')
          ? [span('math-wrap-opportunity', [{ type: 'element', tagName: 'wbr', properties: {}, children: [] }]), part]
          : [part]);
      output.push(span('math-with-punctuation', joined));
    }
    parent.children = output;
  };
}
