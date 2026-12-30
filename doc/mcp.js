(() => {
  const timers = new WeakMap();
  let lastMessage = '';

  const legacyCopy = (text) => {
    const previousFocus = document.activeElement;
    const field = Object.assign(document.createElement('textarea'), { value: text });
    field.setAttribute('readonly', '');
    field.setAttribute('aria-hidden', 'true');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    }
  };

  const report = (button, ok) => {
    const next = button.nextElementSibling;
    const tip = next && next.classList.contains('copy-tip')
      ? next
      : button.parentElement && button.parentElement.querySelector('.copy-tip');
    clearTimeout(timers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    let message = ok ? '已复制' : '复制失败，请手动选中上方文本复制';
    if (message === lastMessage) message += '\u00A0';
    lastMessage = message;
    if (tip) tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    if (tip) requestAnimationFrame(() => { tip.textContent = message; });
    timers.set(button, setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      if (tip) tip.textContent = '';
    }, 2600));
  };

  const readText = (target) => (
    target.matches('input, textarea') ? target.value : target.innerText.trim()
  );

  const copy = async (button, target) => {
    if (!button || !target) return;
    const text = readText(target);
    if (!text) {
      report(button, false);
      return;
    }
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      report(button, true);
    } catch {
      let copied = false;
      try {
        copied = legacyCopy(text);
      } catch {
        copied = false;
      }
      report(button, copied);
    }
  };

  if ('CommandEvent' in window) {
    document.addEventListener('command', (event) => {
      if (typeof event.command !== 'string' || !event.command.startsWith('--copy')) return;
      copy(event.source, event.target);
    }, true);
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest('button[command^="--copy"]');
      if (!button) return;
      copy(button, document.getElementById(button.getAttribute('commandfor') || ''));
    });
  }
})();
