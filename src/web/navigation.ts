export const navigationClient = String.raw`
// Keep the assistant in the document while changing the server-rendered page.
if (window.navigation && window.NavigationPrecommitController) {
  const routes = new Set(['/inbox', '/history', '/archive', '/archive/add', '/configure']);
  let mathAssets;
  function loadMath() {
    return mathAssets ??= loadWorkspaceKatex().then(() => loadWorkspaceScript('/assets/katex/contrib/auto-render.min.js')).catch(() => {
      mathAssets = undefined;
    });
  }

  navigation.addEventListener('navigate', event => {
    const url = new URL(event.destination.url);
    if (!event.canIntercept || event.hashChange || event.formData || event.downloadRequest !== null ||
      event.navigationType === 'reload' ||
      (event.destination.sameDocument && event.navigationType !== 'traverse') ||
      url.origin !== location.origin || (!routes.has(url.pathname) && !url.pathname.startsWith('/events/'))) return;

    let next;
    event.intercept({
      focusReset: 'manual',
      async precommitHandler(controller) {
        const options = { signal: event.signal };
        let response = await fetch(url, { ...options, headers: { 'X-Workspace-Navigation': '1' } });
        const redirect = response.headers.get('X-Workspace-Redirect');
        if (redirect) {
          const destination = new URL(redirect, url);
          controller.redirect(destination.href);
          response = await fetch(destination, options);
        }
        next = new DOMParser().parseFromString(await response.text(), 'text/html');
        if (!next.querySelector('main') || !next.querySelector('.masthead') || !next.querySelector('[data-agent-search]')) {
          throw new Error('无法载入页面');
        }
        if (next.querySelector('link[href="/assets/katex/katex.min.css"]') && !window.renderMathInElement) {
          await loadMath();
        }
        event.signal.throwIfAborted();
      },
      handler() {
        event.signal.throwIfAborted();
        const focusInAssistant = document.activeElement?.closest('.agent-search, .agent-launch');
        document.title = next.title;
        document.body.className = next.body.className;
        document.querySelector('.masthead').replaceWith(next.querySelector('.masthead'));
        const main = next.querySelector('main');
        document.querySelector('main').replaceWith(main);
        const nextForm = next.querySelector('[data-agent-search]');
        const assistant = document.querySelector('[data-agent-search]');
        assistant.action = nextForm.getAttribute('action');
        assistant.elements.question.placeholder = nextForm.elements.question.placeholder;
        const context = document.querySelector('.agent-heading .agent-context');
        const nextContext = next.querySelector('.agent-heading .agent-context');
        if (context && nextContext) context.replaceWith(nextContext);
        else if (context) context.remove();
        else if (nextContext) document.getElementById('news-assistant-title')?.after(nextContext);
        mountPage();
        if (location.pathname === '/archive' && new URLSearchParams(location.search).has('entry') && location.hash.startsWith('#review-')) {
          event.scroll();
        }
        if (!focusInAssistant) {
          const heading = main.querySelector('h1:not(.visually-hidden)') ?? main;
          heading.tabIndex = -1;
          heading.focus({ preventScroll: true });
        }
      },
    });
  });
}
`;
