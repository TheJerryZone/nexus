import { animate as animeAnimate, stagger as animeStagger } from 'animejs';
import { gsap } from 'gsap';
import { animate as motionAnimate } from 'motion';

const query = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

export function reducedMotion(): boolean {
  return query?.matches ?? false;
}

export function enterView(el: Element): void {
  if (reducedMotion()) return;
  gsap.killTweensOf(el);
  gsap.fromTo(el, { opacity: 0, y: 6 }, { opacity: 1, y: 0, duration: 0.28, ease: 'power2.out', clearProps: 'opacity,transform' });
}

export function staggerIn(elements: ArrayLike<Element>): void {
  if (reducedMotion() || !elements.length) return;
  animeAnimate(Array.from(elements) as HTMLElement[], {
    opacity: [0, 1],
    translateY: [10, 0],
    duration: 420,
    delay: animeStagger(45),
    ease: 'outQuad',
    onComplete: (self) => {
      for (const t of self.targets as HTMLElement[]) {
        t.style.removeProperty('opacity');
        t.style.removeProperty('transform');
      }
    },
  });
}

export function sheetIn(el: HTMLElement): void {
  if (reducedMotion()) return;
  motionAnimate(el, { opacity: [0, 1], transform: ['translateY(24px)', 'translateY(0)'] }, { duration: 0.24, ease: 'easeOut' });
}

export function flash(el: HTMLElement): void {
  if (reducedMotion()) return;
  motionAnimate(el, { backgroundColor: ['rgba(56,189,248,0.22)', 'rgba(56,189,248,0)'] }, { duration: 0.8 });
}
