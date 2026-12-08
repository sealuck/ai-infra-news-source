export const assistantMarkdownClient = String.raw`
let assistantMarkdown;
let katexScript;

function loadWorkspaceScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => { script.remove(); reject(new Error('无法加载 ' + src)); };
    document.head.append(script);
  });
}

function loadWorkspaceKatex() {
  const css = '/assets/katex/katex.min.css';
  if (!document.querySelector('link[href="' + css + '"]')) {
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = css;
    document.head.append(stylesheet);
  }
  if (window.katex) return Promise.resolve();
  return katexScript ??= loadWorkspaceScript('/assets/katex/katex.min.js').catch(error => {
    katexScript = undefined;
    throw error;
  });
}

function createAssistantMarkdown() {
  const markdown = window.markdownit({ html: false, breaks: true });
  markdown.validateLink = value => {
    const url = URL.parse(value, location.origin);
    return Boolean(url && !url.username && !url.password && (url.origin === location.origin || url.protocol === 'https:'));
  };
  markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
  markdown.renderer.rules.table_open = (tokens, index, options, _env, renderer) =>
    '<div class="agent-table-scroll">' + renderer.renderToken(tokens, index, options);
  markdown.renderer.rules.table_close = (tokens, index, options, _env, renderer) =>
    renderer.renderToken(tokens, index, options) + '</div>';
  markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
    const url = URL.parse(tokens[index].attrGet('href'), location.origin);
    if (url && url.origin !== location.origin) {
      tokens[index].attrSet('target', '_blank');
      tokens[index].attrSet('rel', 'noopener noreferrer');
    }
    return renderer.renderToken(tokens, index, options);
  };

  // Consume math before Markdown escapes or emphasis can change the TeX source.
  markdown.inline.ruler.before('escape', 'assistant_math', (state, silent) => {
    const start = state.pos;
    const source = state.src;
    const open = ['$$', '\\[', '\\(', '$'].find(delimiter => source.startsWith(delimiter, start));
    if (!open) return false;
    const close = { '\\[': '\\]', '\\(': '\\)' }[open] ?? open;
    const display = open === '$$' || open === '\\[';
    const begin = start + open.length;
    if (open === '$' && /\s/.test(source[begin] ?? ' ')) return false;
    for (let end = begin; end < state.posMax; end++) {
      if (!display && source[end] === '\n') return false;
      if (source.startsWith(close, end) && end > begin && end + close.length <= state.posMax) {
        if (open === '$' && (/\s/.test(source[end - 1]) || /[\d$]/.test(source[end + 1] ?? ''))) continue;
        if (!silent) {
          const token = state.push('assistant_math', '', 0);
          token.content = source.slice(begin, end);
          token.markup = open;
        }
        state.pos = end + close.length;
        return true;
      }
      if (source[end] === '\\') end++;
    }
    return false;
  });
  markdown.block.ruler.before('paragraph', 'assistant_display_math', (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const line = index => state.src.slice(state.bMarks[index] + state.tShift[index], state.eMarks[index]);
    const open = line(startLine).trimEnd();
    const close = { '$$': '$$', '\\[': '\\]' }[open];
    if (!close) return false;
    let end = startLine + 1;
    while (end < endLine && line(end).trimEnd() !== close) end++;
    if (end === endLine) return false;
    if (!silent) {
      const token = state.push('assistant_math', '', 0);
      token.content = state.getLines(startLine + 1, end, state.blkIndent, false);
      token.markup = open;
      state.line = end + 1;
    }
    return true;
  }, { alt: ['paragraph'] });
  markdown.renderer.rules.assistant_math = (tokens, index) => {
    const token = tokens[index];
    const display = token.markup === '$$' || token.markup === '\\[';
    return '<span class="agent-math' + (display ? ' agent-math-display' : '') + '">' + markdown.utils.escapeHtml(token.content) + '</span>';
  };
  return markdown;
}

function loadAssistantMarkdown() {
  return assistantMarkdown ??= loadWorkspaceScript('/assets/markdown-it.js').then(createAssistantMarkdown).catch(error => {
    assistantMarkdown = undefined;
    throw error;
  });
}
`;
