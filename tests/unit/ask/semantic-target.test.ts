import { captureContextMenuTarget, CONTEXT_TARGET_TTL_MS, resolveSemanticContainer, stepTargetChild, stepTargetParent, watchContextMenuTarget } from '@/ask/dom-inspector';

const LONG = 'This card has more than forty characters of real text in it.';
const byId = (id: string) => document.getElementById(id)!;
const anyone = () => true;

/** jsdom has no layout: give elements a size where a test is about area. */
function setRect(el: Element, width: number, height: number) {
  el.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
}

describe('resolveSemanticContainer', () => {
  it.each([
    ['a Facebook post', `<div id="post" role="article"><div><div><span id="hit">${LONG}</span></div></div></div>`],
    ['a plain article', `<article id="post"><p>${LONG} <b id="hit">bold</b></p></article>`],
    ['a post on X', `<div id="post" data-testid="tweet"><div><div><img id="hit" alt="photo"></div></div></div>`],
    ['a LinkedIn update', `<div id="post" data-urn="urn:li:activity:1"><div><span id="hit">text</span></div></div>`],
    ['an image inside a post', `<div id="post" role="article"><a href="#"><div><img id="hit" alt=""></div></a></div>`],
  ])('finds %s from what was right-clicked', (_name, html) => {
    document.body.innerHTML = `<main><div>${html}</div></main>`;
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('post'));
  });

  it('takes the nearest post when posts are nested (a comment inside a post)', () => {
    document.body.innerHTML = `<div id="outer" role="article"><p>${LONG}</p><div id="comment" role="article"><span id="hit">nice</span></div></div>`;
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('comment'));
  });

  it('returns the post itself when it was right-clicked', () => {
    document.body.innerHTML = '<article id="post">text</article>';
    expect(resolveSemanticContainer(byId('post'))).toBe(byId('post'));
  });

  it('prefers a post over a nearer card', () => {
    document.body.innerHTML = `<article id="post"><ul><li id="item">${LONG} <span id="hit">x</span></li></ul></article>`;
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('post'));
  });

  it('falls back to a section or list item with real text', () => {
    document.body.innerHTML = `<ul><li id="card"><span id="hit">${LONG}</span></li></ul><section id="sec"><p id="hit2">${LONG}</p></section>`;
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('card'));
    expect(resolveSemanticContainer(byId('hit2'))).toBe(byId('sec'));
  });

  it('keeps the element when the card has little text or is the whole page', () => {
    document.body.innerHTML = `<ul><li><span id="short">Home</span></li></ul><section id="layout"><p id="hit">${LONG}</p></section>`;
    expect(resolveSemanticContainer(byId('short'))).toBe(byId('short'));
    setRect(document.body, 1000, 2000);
    setRect(byId('layout'), 1000, 1900);
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('hit'));
    setRect(byId('layout'), 600, 300);
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('layout'));
  });

  it('climbs eight ancestors and no further', () => {
    const nest = (depth: number) => `<article id="post">${'<div>'.repeat(depth - 1)}<span id="hit">x</span>${'</div>'.repeat(depth - 1)}</article>`;
    document.body.innerHTML = nest(8);
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('post'));
    document.body.innerHTML = nest(9);
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('hit'));
  });

  it('never returns the page itself', () => {
    document.body.innerHTML = '<span id="hit">x</span>';
    document.body.setAttribute('role', 'article');
    expect(resolveSemanticContainer(byId('hit'))).toBe(byId('hit'));
    expect(resolveSemanticContainer(document.body)).toBe(document.body);
    document.body.removeAttribute('role');
  });

  it('reaches a post from inside a shadow root', () => {
    document.body.innerHTML = '<article id="post"><div id="host"></div></article>';
    const root = byId('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<span id="hit">x</span>';
    expect(resolveSemanticContainer(root.getElementById('hit')!)).toBe(byId('post'));
  });
});

describe('widening and narrowing the target', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main id="main"><h1>Feed</h1>
        <div id="wrap1"><div id="wrap2"><article id="post">
          <header id="head">Author</header>
          <div id="body"><div id="bare"><p id="para">Some <b id="raw">bold</b> text</p></div></div>
        </article></div></div>
      </main>`;
  });

  it('steps up to the nearest ancestor that holds more, skipping bare wrappers', () => {
    expect(stepTargetParent(byId('raw'))).toBe(byId('para'));
    expect(stepTargetParent(byId('para'))).toBe(byId('post'));
    expect(stepTargetParent(byId('post'))).toBe(byId('main'));
    expect(stepTargetParent(byId('main'))).toBeNull();
  });

  it('steps back down towards what was right-clicked', () => {
    const raw = byId('raw');
    expect(stepTargetChild(byId('main'), raw)).toBe(byId('post'));
    expect(stepTargetChild(byId('post'), raw)).toBe(byId('para'));
    expect(stepTargetChild(byId('para'), raw)).toBe(raw);
    expect(stepTargetChild(raw, raw)).toBeNull();
  });

  it('does not step down into another branch', () => {
    expect(stepTargetChild(byId('head'), byId('raw'))).toBeNull();
  });
});

describe('the right-click target', () => {
  const rightClick = (el: Element, init: MouseEventInit = {}) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 40, clientY: 50, ...init });
    el.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    document.body.innerHTML = `<div id="post" role="article"><p>${LONG} <span id="hit">here</span></p></div>`;
  });

  it('keeps the element, its post and where the pointer was', () => {
    const target = captureContextMenuTarget(rightClick(byId('hit')), anyone, 1000)!;
    expect(target.rawTarget.deref()).toBe(byId('hit'));
    expect(target.semanticTarget.deref()).toBe(byId('post'));
    expect(target).toMatchObject({ clientX: 40, clientY: 50, capturedAt: 1000 });
  });

  it('ignores a right-click made by page script', () => {
    expect(captureContextMenuTarget(rightClick(byId('hit')))).toBeNull();
    const watch = watchContextMenuTarget(document);
    rightClick(byId('hit'));
    expect(watch.current()).toBeNull();
    watch.dispose();
  });

  it('ignores a right-click on the extension’s own UI', () => {
    document.body.insertAdjacentHTML('beforeend', '<dewee-ask id="own"></dewee-ask>');
    expect(captureContextMenuTarget(rightClick(byId('own')), anyone)).toBeNull();
  });

  it('remembers the latest right-click even when the page stops the event', () => {
    document.addEventListener('contextmenu', (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    const watch = watchContextMenuTarget(document, anyone);
    rightClick(byId('hit'));
    expect(watch.current()?.rawTarget.deref()).toBe(byId('hit'));
    rightClick(byId('post'));
    expect(watch.current()?.rawTarget.deref()).toBe(byId('post'));
    watch.clear();
    expect(watch.current()).toBeNull();
    watch.dispose();
  });

  it('forgets the target after a minute, or when it left the page', () => {
    let now = 5000;
    const watch = watchContextMenuTarget(document, anyone, () => now);
    rightClick(byId('hit'));
    now += CONTEXT_TARGET_TTL_MS - 1;
    expect(watch.current()).not.toBeNull();
    now += 1;
    expect(watch.current()).toBeNull();

    rightClick(byId('hit'));
    byId('hit').remove();
    expect(watch.current()).toBeNull();
    watch.dispose();
  });

  it('stops listening once disposed', () => {
    const watch = watchContextMenuTarget(document, anyone);
    watch.dispose();
    rightClick(byId('hit'));
    expect(watch.current()).toBeNull();
  });
});
