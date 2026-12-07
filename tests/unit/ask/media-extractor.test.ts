import { bestSrcsetUrl, extractMedia, MEDIA_MAX } from '@/ask/media-extractor';

const byId = (id: string) => document.getElementById(id)!;
const CDN = 'https://cdn.example.com';
const urls = (items: ReturnType<typeof extractMedia>) => items.map((item) => item.cleanUrl);

afterEach(() => {
  document.head.innerHTML = '';
});

describe('bestSrcsetUrl', () => {
  it.each([
    ['the widest candidate', `${CDN}/s.jpg 320w, ${CDN}/l.jpg 1280w, ${CDN}/m.jpg 640w`, `${CDN}/l.jpg`],
    ['the highest density', `${CDN}/1x.jpg, ${CDN}/3x.jpg 3x, ${CDN}/2x.jpg 2x`, `${CDN}/3x.jpg`],
    ['a width over a density', `${CDN}/dense.jpg 3x, ${CDN}/wide.jpg 800w`, `${CDN}/wide.jpg`],
    ['an address with commas in it', `${CDN}/w_300,h_200/a.jpg 1x, ${CDN}/w_600,h_400/a.jpg 2x`, `${CDN}/w_600,h_400/a.jpg`],
    ['a single address', `${CDN}/only.jpg`, `${CDN}/only.jpg`],
    ['a comma right after an address', `${CDN}/a.jpg, ${CDN}/b.jpg 2x`, `${CDN}/b.jpg`],
  ])('picks %s', (_name, srcset, best) => {
    expect(bestSrcsetUrl(srcset)).toBe(best);
  });

  it('gives nothing for an empty list', () => {
    expect(bestSrcsetUrl('  ,  ')).toBeNull();
  });
});

describe('extractMedia in an element', () => {
  it('collects images, video, audio, posters and background images', () => {
    document.body.innerHTML = `
      <article id="post" style="background-image: url('${CDN}/bg.png')">
        <img src="${CDN}/small.jpg" srcset="${CDN}/small.jpg 320w, ${CDN}/large.jpg 1280w" alt="  A   cat ">
        <img src="${CDN}/plain.jpg">
        <video src="${CDN}/clip.mp4" poster="${CDN}/poster.jpg" aria-label="Clip"><source src="${CDN}/clip.webm"></video>
        <audio title="Song"><source src="${CDN}/song.mp3"><source src="${CDN}/song.ogg"></audio>
        <div style="background-image: linear-gradient(#000, #fff), url(${CDN}/child-bg.jpg)">text</div>
      </article>`;
    const items = extractMedia(byId('post'));
    expect(items.map(({ kind, source, cleanUrl, alt }) => [kind, source, cleanUrl.replace(CDN, ''), alt])).toEqual([
      ['image', 'img', '/large.jpg', 'A cat'],
      ['image', 'img', '/plain.jpg', ''],
      ['video', 'video', '/clip.mp4', 'Clip'],
      ['video', 'video', '/clip.webm', 'Clip'],
      ['image', 'poster', '/poster.jpg', 'Clip'],
      ['audio', 'audio', '/song.mp3', 'Song'],
      ['audio', 'audio', '/song.ogg', 'Song'],
      ['image', 'background', '/bg.png', ''],
      ['image', 'background', '/child-bg.jpg', ''],
    ]);
    expect(items.every((item) => !item.signed && item.rawUrl === item.cleanUrl)).toBe(true);
  });

  it('takes the element itself when it is the media', () => {
    document.body.innerHTML = `<img id="pic" src="${CDN}/one.jpg" alt="One">`;
    expect(extractMedia(byId('pic'))).toEqual([{ kind: 'image', source: 'img', alt: 'One', cleanUrl: `${CDN}/one.jpg`, rawUrl: `${CDN}/one.jpg`, signed: false }]);
  });

  it('does not read background images below the direct children', () => {
    document.body.innerHTML = `<div id="card"><div><span style="background-image: url(${CDN}/deep.png)"></span></div></div>`;
    expect(extractMedia(byId('card'))).toEqual([]);
  });

  it('resolves a relative address against the page', () => {
    document.body.innerHTML = '<p id="p"><img src="/images/rel.png"></p>';
    expect(urls(extractMedia(byId('p')))).toEqual([new URL('/images/rel.png', document.baseURI).href]);
  });

  it('accepts only http and https: no data, blob, javascript or other schemes', () => {
    document.body.innerHTML = `
      <div id="mix" style="background-image: url(data:image/png;base64,AAAA)">
        <img src="data:image/png;base64,iVBORw0KGgo="><img src="blob:https://example.com/5f1c"><img src="javascript:alert(1)">
        <img src="file:///etc/passwd"><img src="chrome-extension://abc/icon.png"><img src=""><img>
        <video src="blob:https://example.com/9a" poster="data:image/gif;base64,R0lG"></video>
        <img src="http://plain.example.com/ok.gif"><img src="${CDN}/ok.jpg">
      </div>`;
    const items = extractMedia(byId('mix'));
    expect(urls(items)).toEqual(['http://plain.example.com/ok.gif', `${CDN}/ok.jpg`]);
    expect(JSON.stringify(items)).not.toMatch(/base64|blob:|javascript:/);
  });

  it('marks a signed address and offers it without the signature', () => {
    const signed = `https://bucket.s3.amazonaws.com/photo.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600&X-Amz-Signature=deadbeef&versionId=7`;
    const cloudfront = 'https://d1.cloudfront.net/v.mp4?Expires=1735689600&Signature=abc&Key-Pair-Id=K1';
    document.body.innerHTML = `<div id="d"><img src="${signed}" alt="Photo"><video src="${cloudfront}"></video><img src="https://img.example.com/a.png?width=640&format=webp#frag"><img src="https://img.example.com/t.png?token=abc"></div>`;
    expect(extractMedia(byId('d'))).toEqual([
      { kind: 'image', source: 'img', alt: 'Photo', cleanUrl: 'https://bucket.s3.amazonaws.com/photo.jpg?versionId=7', rawUrl: signed, signed: true },
      { kind: 'video', source: 'video', alt: '', cleanUrl: 'https://d1.cloudfront.net/v.mp4', rawUrl: cloudfront, signed: true },
      // A fragment alone is not a signature.
      { kind: 'image', source: 'img', alt: '', cleanUrl: 'https://img.example.com/a.png?width=640&format=webp', rawUrl: 'https://img.example.com/a.png?width=640&format=webp#frag', signed: false },
      { kind: 'image', source: 'img', alt: '', cleanUrl: 'https://img.example.com/t.png', rawUrl: 'https://img.example.com/t.png?token=abc', signed: true },
    ]);
  });

  it('lists an address once', () => {
    document.body.innerHTML = `<div id="d"><img src="${CDN}/same.jpg"><img src="${CDN}/same.jpg#again"><video poster="${CDN}/same.jpg"></video><img src="${CDN}/other.jpg"></div>`;
    expect(urls(extractMedia(byId('d')))).toEqual([`${CDN}/same.jpg`, `${CDN}/other.jpg`]);
  });

  it('never returns more than twenty', () => {
    document.body.innerHTML = `<div id="many">${Array.from({ length: 60 }, (_, i) => `<img src="${CDN}/${i}.jpg">`).join('')}</div>`;
    expect(extractMedia(byId('many'))).toHaveLength(MEDIA_MAX);
    expect(MEDIA_MAX).toBe(20);
    expect(extractMedia(byId('many'), 500)).toHaveLength(20);
    expect(extractMedia(byId('many'), 3)).toHaveLength(3);
    document.head.innerHTML = Array.from({ length: 30 }, (_, i) => `<meta property="og:image" content="${CDN}/og-${i}.jpg">`).join('');
    expect(extractMedia(document)).toHaveLength(20);
  });

  it('skips hidden and sensitive parts of the page', () => {
    document.body.innerHTML = `
      <div id="d"><div hidden><img src="${CDN}/hidden.jpg"></div><div style="display:none"><video src="${CDN}/none.mp4"></video></div>
        <img aria-hidden="true" src="${CDN}/aria.jpg"><div contenteditable aria-label="Card number"><img src="${CDN}/card.png"></div>
        <div style="display:none; background-image: url(${CDN}/hidden-bg.png)"></div><img src="${CDN}/shown.jpg"></div>
      <div id="gone" hidden style="background-image: url(${CDN}/gone.png)"><img src="${CDN}/gone.jpg"></div>
      <div id="secret" contenteditable data-testid="otp-input"><img src="${CDN}/qr.png"></div>`;
    expect(urls(extractMedia(byId('d')))).toEqual([`${CDN}/shown.jpg`]);
    expect(extractMedia(byId('gone'))).toEqual([]);
    expect(extractMedia(byId('secret'))).toEqual([]);
  });

  it('skips media inside a plain element named as a secret', () => {
    for (const id of ['otp-code', 'revealedPassword']) {
      document.body.innerHTML = `
        <div id="card"><div id="${id}" style="background-image: url(${CDN}/secret-bg.png)">
            <span id="inner"><img id="qr" src="${CDN}/qr.png"></span><video src="${CDN}/code.mp4" poster="${CDN}/code.jpg"></video>
            <b id="bg" style="background-image: url(${CDN}/inner-bg.png)">1</b></div>
          <img src="${CDN}/shown.jpg"></div>`;
      // Pointed at directly, at something around it, and at something inside it.
      expect(extractMedia(byId(id))).toEqual([]);
      expect(urls(extractMedia(byId('card')))).toEqual([`${CDN}/shown.jpg`]);
      for (const inner of ['inner', 'qr', 'bg']) expect(extractMedia(byId(inner))).toEqual([]);
      const range = document.createRange();
      range.selectNodeContents(byId('inner'));
      expect(extractMedia(range)).toEqual([]);
      expect(urls(extractMedia(document))).toEqual([`${CDN}/shown.jpg`]);
    }
  });
});

describe('extractMedia in a selection', () => {
  it('collects only the media the range touches', () => {
    document.body.innerHTML = `<p id="a">before <img src="${CDN}/in-a.jpg"></p><p id="b">middle <img src="${CDN}/in-b.jpg"></p><p id="c">after <img src="${CDN}/in-c.jpg"></p>`;
    const range = document.createRange();
    range.setStartBefore(byId('a'));
    range.setEndAfter(byId('b'));
    expect(urls(extractMedia(range))).toEqual([`${CDN}/in-a.jpg`, `${CDN}/in-b.jpg`]);
  });

  it('finds the media of a selection far down a long page', () => {
    const before = Array.from({ length: 400 }, (_, i) => `<img src="${CDN}/feed-${i}.jpg">`).join('');
    document.body.innerHTML = `<div>${before}</div><p id="late">selected <img src="${CDN}/late.jpg"></p>`;
    const range = document.createRange();
    // The range sits directly in the body, so the whole page is what gets searched.
    range.setStartBefore(byId('late'));
    range.setEndAfter(byId('late'));
    expect(range.commonAncestorContainer).toBe(document.body);
    expect(urls(extractMedia(range))).toEqual([`${CDN}/late.jpg`]);
    range.setStartBefore(document.body.firstChild!);
    expect(urls(extractMedia(range))).toHaveLength(20);
  });

  it('gives nothing for a selection of plain text', () => {
    document.body.innerHTML = `<p id="a" style="background-image: url(${CDN}/bg.png)">just text</p>`;
    const range = document.createRange();
    range.selectNodeContents(byId('a').firstChild!);
    expect(extractMedia(range)).toEqual([]);
  });
});

describe('extractMedia in the page', () => {
  it('starts with the page’s share images, then its media', () => {
    document.head.innerHTML = `
      <meta property="og:image" content="${CDN}/og.jpg"><meta name="twitter:image" content="${CDN}/tw.jpg">
      <meta property="og:image:secure_url" content="${CDN}/og.jpg"><meta property="og:title" content="${CDN}/not-an-image">
      <meta property="og:image" content="data:image/png;base64,AAAA">`;
    document.body.innerHTML = `<main style="background-image: url(${CDN}/page-bg.png)"><img src="${CDN}/body.jpg"><audio src="${CDN}/a.mp3"></audio></main>`;
    const items = extractMedia(document);
    expect(items.map(({ source, cleanUrl }) => [source, cleanUrl.replace(CDN, '')])).toEqual([
      ['meta', '/og.jpg'],
      ['meta', '/tw.jpg'],
      ['img', '/body.jpg'],
      ['audio', '/a.mp3'],
    ]);
  });
});
