export function installTooltips(root: Document = document): () => void {
  const tip = root.createElement('div');
  tip.className = 'tooltip';
  tip.id = 'nexus-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  root.body.append(tip);
  let owner: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const position = () => {
    if (!owner) return;
    const r = owner.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const vw = root.documentElement.clientWidth;
    let left = r.left + r.width / 2 - t.width / 2;
    left = Math.max(8, Math.min(vw - t.width - 8, left));
    let top = r.bottom + 8;
    if (top + t.height > root.documentElement.clientHeight - 8) top = r.top - t.height - 8;
    tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  };

  const show = (el: HTMLElement) => {
    const title = el.getAttribute('title');
    if (title) {
      el.dataset.tip = title;
      el.removeAttribute('title');
    }
    const text = el.dataset.tip;
    if (!text) return;
    owner = el;
    tip.textContent = text;
    tip.hidden = false;
    el.setAttribute('aria-describedby', tip.id);
    position();
  };

  const hide = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (owner) owner.removeAttribute('aria-describedby');
    owner = null;
    tip.hidden = true;
  };

  const findTarget = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('[title], [data-tip]') : null);

  const onOver = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const el = findTarget(e);
    if (!el || el === owner) return;
    hide();
    timer = setTimeout(() => show(el), 350);
  };
  const onOut = (e: PointerEvent) => {
    const el = findTarget(e);
    if (el && e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
    hide();
  };
  const onFocus = (e: FocusEvent) => {
    const el = findTarget(e);
    if (el && (e.target as HTMLElement).matches(':focus-visible')) show(el);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') hide();
  };

  root.addEventListener('pointerover', onOver);
  root.addEventListener('pointerout', onOut);
  root.addEventListener('pointerdown', hide);
  root.addEventListener('focusin', onFocus);
  root.addEventListener('focusout', hide);
  root.addEventListener('keydown', onKey);
  root.addEventListener('scroll', hide, true);
  return () => {
    hide();
    root.removeEventListener('pointerover', onOver);
    root.removeEventListener('pointerout', onOut);
    root.removeEventListener('pointerdown', hide);
    root.removeEventListener('focusin', onFocus);
    root.removeEventListener('focusout', hide);
    root.removeEventListener('keydown', onKey);
    root.removeEventListener('scroll', hide, true);
    tip.remove();
  };
}
