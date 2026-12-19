import {expect, test} from '@playwright/test';
import {AxeBuilder} from '@axe-core/playwright';
import {performance} from 'node:perf_hooks';
import {createRoom, fixture, joinRoom, percentile} from './harness.js';
import type {Fixture, Http} from './harness.js';

async function checkAccessibility(page: import('@playwright/test').Page) {
  const result = await new AxeBuilder({page}).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(result.violations.map(violation => ({
    id: violation.id, nodes: violation.nodes.map(node => ({target: node.target, summary: node.failureSummary})),
  }))).toEqual([]);
}

let env: Fixture;
test.beforeAll(async () => {env = await fixture();});
test.afterAll(async () => {await env?.close();});

test('mobile: email, editor, 800-ms autosave, CSV preview, join and full turn', async ({browser}) => {
  const hostContext = await browser.newContext({viewport: {width: 320, height: 690}, reducedMotion: 'reduce'});
  const guestContext = await browser.newContext({viewport: {width: 393, height: 852}, isMobile: true, hasTouch: true});
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  await guest.addInitScript(() => {
    const audio = {stereo: 0, tones: 0};
    Object.defineProperty(window, '__cericuitAudio', {value: audio});
    const stereo = AudioContext.prototype.createStereoPanner;
    AudioContext.prototype.createStereoPanner = function () {audio.stereo++; return stereo.call(this);};
    const oscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {audio.tones++; return oscillator.call(this);};
  });
  const pageErrors: string[] = [];
  host.on('pageerror', error => pageErrors.push(error.message));
  guest.on('pageerror', error => pageErrors.push(error.message));
  await host.goto(env.origin);
  await expect(host.getByRole('heading', {name: 'Satu kartu, banyak cerita.'})).toBeVisible();
  expect(await host.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await checkAccessibility(host);
  await host.getByRole('link', {name: /Buat ruang/}).click();
  await expect(host).toHaveURL(/\/masuk\?next=%2Fbuat/);
  const address = 'browser@cericuit.example';
  await host.getByRole('textbox', {name: 'Alamat email'}).fill(address);
  await host.getByRole('button', {name: 'Kirim tautan masuk'}).click();
  await expect(host.getByRole('heading', {name: 'Periksa emailmu!'})).toBeVisible();
  await host.goto(await env.latestLink(address));
  await host.getByRole('button', {name: 'Masuk ke Cericuit'}).click();
  await host.getByRole('textbox', {name: 'Nama ruang'}).fill('Cerita Sore');
  await host.getByRole('textbox', {name: 'Nama koleksi'}).fill('Koleksi Sore');
  await host.getByRole('button', {name: /Tambah pertanyaan/}).click();
  await host.getByRole('textbox', {name: 'Pertanyaan 1', exact: true}).fill('Apa jajanan favoritmu waktu kecil?');
  await expect(host.getByText('✓ Tersimpan')).toBeVisible();
  await host.reload();
  await expect(host.getByRole('textbox', {name: 'Pertanyaan 1', exact: true})).toHaveValue('Apa jajanan favoritmu waktu kecil?');
  await checkAccessibility(host);
  await host.getByRole('button', {name: /Impor CSV/}).click();
  const dialog = host.getByRole('dialog', {name: 'Impor CSV'});
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'rusak.csv', mimeType: 'text/csv', buffer: Buffer.from('judul\nhilang'),
  });
  await dialog.getByRole('button', {name: 'Lihat pratinjau'}).click();
  await expect(dialog.getByRole('alert')).toContainText('Kolom wajib');
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'koleksi.csv', mimeType: 'text/csv',
    buffer: Buffer.from('\uFEFFpertanyaan,kategori\r\n"Apa jajanan favoritmu waktu kecil?",Nostalgia\r\n"Kalau libur besok, mau ke mana?",Santai\r\n"",Santai'),
  });
  await dialog.getByRole('button', {name: 'Lihat pratinjau'}).click();
  await expect(dialog.getByText('1 valid · 1 duplikat · 1 bermasalah')).toBeVisible();
  await dialog.getByRole('button', {name: 'Tambahkan yang valid'}).click();
  await host.getByRole('button', {name: 'Hapus kartu 2'}).click();
  await host.getByRole('button', {name: 'Urungkan'}).click();
  await expect(host.getByRole('textbox', {name: 'Pertanyaan 2', exact: true})).toHaveValue('Kalau libur besok, mau ke mana?');
  await host.getByRole('button', {name: 'Simpan dan buka ruang'}).click();
  await host.getByRole('button', {name: 'Bagikan undangan'}).click();
  const invite = await host.evaluate(async () => {
    const id = location.pathname.split('/').at(-1);
    return (await (await fetch('/api/sessions/' + id + '/invite')).json()).code as string;
  });
  await host.getByRole('button', {name: 'Kembali'}).click();
  await guest.goto(env.origin + '/gabung/' + invite);
  await expect(guest.getByRole('heading', {name: 'Cerita Sore'})).toBeVisible();
  await guest.getByRole('textbox', {name: 'Nama panggilan'}).fill('Naya');
  await guest.getByRole('radio', {name: 'Kelinci'}).check();
  await guest.getByRole('button', {name: 'Gabung'}).click();
  await guest.getByRole('button', {name: 'Musik latar'}).tap();
  await expect(guest.getByRole('button', {name: 'Musik latar'})).toHaveAttribute('aria-pressed', 'false');
  expect(await guest.evaluate(() => localStorage.getItem('cericuit.music'))).toBe('false');
  expect(await guest.getByRole('button', {name: 'Efek suara'}).getAttribute('aria-pressed')).toBe('true');
  await host.getByRole('button', {name: 'Mulai'}).click();
  await host.getByRole('button', {name: 'Ketuk untuk menarik kartu'}).press('Enter');
  await expect(host.locator('[data-card-state="open"]')).toBeVisible();
  await expect(guest.locator('[data-card-state="open"]')).toBeVisible();
  expect(await guest.locator('.cc-question').innerText()).toEqual(await host.locator('.cc-question').innerText());
  await checkAccessibility(host);
  const audio = await guest.evaluate(() => (window as unknown as {__cericuitAudio:{stereo:number;tones:number}}).__cericuitAudio);
  expect(audio.stereo).toBeGreaterThanOrEqual(3);
  expect(audio.tones).toBeGreaterThanOrEqual(13);
  await host.getByRole('button', {name: 'Aku sudah cerita'}).click();
  await guest.getByRole('button', {name: 'Setuju'}).click();
  await host.getByRole('button', {name: /Lanjut ke Naya/}).click();
  await expect(guest.getByRole('heading', {name: 'Giliran Naya!'})).toBeVisible();
  await host.getByRole('button', {name: 'Tutup ruang'}).click();
  await host.getByRole('dialog').getByRole('button', {name: 'Tutup ruang'}).click();
  await expect(host).toHaveURL(/\/ruangku$/);
  await expect(guest).toHaveURL(/\/terima-kasih$/);
  await guest.goto(env.origin + '/gabung/' + invite);
  await expect(guest.getByRole('heading', {name: /Sesi sudah selesai/})).toBeVisible();
  expect(pageErrors).toEqual([]);
  await hostContext.close(); await guestContext.close();
});

test('15 browser clients render and open the same server-timed card', async ({browser, browserName}) => {
  const owner = (await env.signIn('browser-group@cericuit.example')).client;
  const room = await createRoom(owner, 'Uji Lima Belas');
  const clients: Http[] = [owner];
  for (let i = 1; i <= 14; i++) clients.push(await joinRoom(env.origin, room.code, 'Tamu ' + i));
  const contexts = await Promise.all(clients.map(() => browser.newContext({viewport: {width: 360, height: 780}, isMobile: true, hasTouch: true})));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const errors: string[] = [];
  for (const [index, page] of pages.entries()) {
    page.on('pageerror', error => errors.push(error.message));
    const cookie = clients[index].cookie.split('; ')[0];
    const [name, value] = cookie.split('=');
    await contexts[index].addCookies([{name, value, url: env.origin, httpOnly: true, sameSite: 'Lax'}]);
    await page.addInitScript(() => {
      const marks: number[] = [];
      Object.defineProperty(window, '__cericuitOpening', {value: marks});
      const timings = {taps: [] as number[], starts: [] as number[]};
      Object.defineProperty(window, '__cericuitTimings', {value: timings});
      document.addEventListener('click', event => {
        const button = event.target instanceof Element ? event.target.closest('button') : null;
        if (button?.classList.contains('cc-card-hit') || button?.textContent?.includes('Tarik kartu')) {
          timings.taps.push(performance.timeOrigin + performance.now());
        }
      }, true);
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args: Parameters<Element['animate']>) {
        const animation = animate.apply(this, args);
        if (this.classList.contains('cc-card') && animation.effect?.getTiming().duration === 1100) {
          void animation.ready.then(() => {
            const timing = animation.effect?.getTiming();
            if (typeof animation.startTime === 'number' && timing) {
              timings.starts.push(performance.timeOrigin + animation.startTime + (timing.delay ?? 0));
            }
          }).catch(() => {});
        }
        return animation;
      };
      new MutationObserver(records => {
        for (const record of records) {
          if (record.target instanceof HTMLElement && record.target.dataset.cardState === 'open') {
            marks.push(performance.timeOrigin + performance.now());
          }
        }
      }).observe(document, {subtree: true, attributes: true, attributeFilter: ['data-card-state']});
    });
  }
  const [host, ...guests] = pages;
  try {
    await Promise.all(pages.map(page => page.goto(env.origin + '/s/' + room.id)));
    await expect(host.getByRole('button', {name: /15 \/ 15 pemain/})).toBeVisible();
    await host.getByRole('button', {name: 'Mulai'}).click();
    const spreads: number[] = [];
    const tapLatency: number[] = [];
    for (let turn = 0; turn < 5; turn++) {
      const speaker = pages[turn];
      const listeners = pages.filter(page => page !== speaker);
      const tapStart = performance.now();
      await speaker.getByRole('button', {name: /Tarik kartu/}).click();
      await Promise.all(pages.map(page => expect(page.locator('[data-card-state="open"]')).toBeVisible()));
      const renderingMs = performance.now() - tapStart;
      const rendered = await Promise.all(pages.map(page => page.locator('.cc-question').innerText()));
      expect(new Set(rendered).size).toBe(1);
      const marks = await Promise.all(pages.map(page => page.evaluate(() =>
        (window as unknown as {__cericuitOpening: number[]}).__cericuitOpening.at(-1),
      )));
      expect(marks.every(mark => typeof mark === 'number')).toBe(true);
      const times = marks as number[];
      spreads.push(Math.max(...times) - Math.min(...times));
      const timing = await speaker.evaluate(() => (window as unknown as {
        __cericuitTimings: {taps: number[]; starts: number[]};
      }).__cericuitTimings);
      expect(timing.starts.at(-1)).toBeDefined();
      expect(timing.taps.at(-1)).toBeDefined();
      tapLatency.push(timing.starts.at(-1)! - timing.taps.at(-1)!);
      console.log(JSON.stringify({browserTurn: turn + 1, renderedMs: Math.round(renderingMs), openSpreadMs: Math.round(spreads.at(-1)!)}));
      await speaker.getByRole('button', {name: 'Aku sudah cerita'}).click();
      await Promise.all(listeners.slice(0, 8).map(page => page.getByRole('button', {name: 'Setuju', exact: true}).click()));
      await speaker.getByRole('button', {name: /Lanjut ke/}).click();
    }
    console.log(JSON.stringify({browserClients: pages.length, measuredTurns: spreads.length, renderOpenSpreadP95Ms: percentile(spreads), tapToAnimationP95Ms: percentile(tapLatency)}));
    await contexts[1].setOffline(true);
    await expect(guests[0].getByText(/Koneksi terputus|sedang offline/)).toBeVisible();
    const reconnectAt = performance.now();
    await contexts[1].setOffline(false);
    await expect(guests[0].getByText(/Koneksi terputus|sedang offline/)).toBeHidden();
    console.log(JSON.stringify({browserRecoveryAfterOfflineMs: Math.round(performance.now() - reconnectAt)}));
    if (browserName === 'chromium') {
      const background = await contexts[14].newCDPSession(pages[14]);
      await background.send('Page.setWebLifecycleState', {state: 'frozen'});
      await pages[5].getByRole('button', {name: /Tarik kartu/}).click();
      await expect(host.locator('[data-card-state="open"]')).toBeVisible();
      await background.send('Page.setWebLifecycleState', {state: 'active'});
      await expect(pages[14].locator('[data-card-state="open"]')).toBeVisible();
      expect(await pages[14].locator('.cc-question').innerText()).toBe(await host.locator('.cc-question').innerText());
    }
    expect(errors).toEqual([]);
  } finally {await Promise.all(contexts.map(context => context.close()));}
});

test('cold guest seeks an in-flight card after its first accurate clock sample', async ({browser}) => {
  const owner = (await env.signIn('late-clock@cericuit.example')).client;
  const room = await createRoom(owner, 'Jam Klien Baru');
  const clients = [
    owner,
    await joinRoom(env.origin, room.code, 'Pendengar'),
    await joinRoom(env.origin, room.code, 'Tamu Baru'),
  ];
  const contexts = await Promise.all(clients.map(() => browser.newContext()));
  const [host, listener, late] = await Promise.all(contexts.map(context => context.newPage()));
  const endpoint = env.origin + '/s/' + room.id;
  try {
    for (const [index, context] of contexts.entries()) {
      const [name, value] = clients[index].cookie.split('; ')[0].split('=');
      await context.addCookies([{name, value, url: env.origin}]);
      await context.addInitScript(() => {
        const marks: number[] = [];
        Object.defineProperty(window, '__revealMarks', {value: marks});
        new MutationObserver(records => {
          for (const record of records) {
            if (record.target instanceof HTMLElement && record.target.dataset.cardState === 'open') {
              marks.push(performance.timeOrigin + performance.now());
            }
          }
        }).observe(document, {subtree: true, attributes: true, attributeFilter: ['data-card-state']});
      });
    }
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const routeSeen = new Promise<void>(resolve => {entered = resolve;});
    await contexts[2].routeWebSocket(/\/ws\?/, async socket => {
      entered();
      await gate;
      const server = socket.connectToServer();
      socket.onMessage(message => {setTimeout(() => server.send(message), 180);});
      server.onMessage(message => {setTimeout(() => socket.send(message), 180);});
    });
    await Promise.all([host.goto(endpoint), listener.goto(endpoint), late.goto(endpoint)]);
    await routeSeen;
    await host.getByRole('button', {name: 'Mulai'}).click();
    await host.getByRole('button', {name: /Tarik kartu/}).click();
    await expect(host.locator('[data-card-state="revealing"]')).toBeVisible();
    release();
    await expect(late.locator('[data-card-state="open"]')).toBeVisible();
    const cards = await Promise.all([host, listener, late].map(page => page.locator('.cc-question').innerText()));
    expect(new Set(cards).size).toBe(1);
    const marks = await Promise.all([host, listener, late].map(page => page.evaluate(() =>
      (window as unknown as {__revealMarks: number[]}).__revealMarks.at(-1)!,
    )));
    expect(marks.every(Number.isFinite)).toBe(true);
    const spread = Math.max(...marks) - Math.min(...marks);
    console.log(JSON.stringify({coldGuestOneWayDelayMs: 180, coldGuestOpenSpreadMs: Math.round(spread * 100) / 100}));
    expect(spread).toBeLessThanOrEqual(100);
  } finally {await Promise.all(contexts.map(context => context.close()));}
});

test('the isolated prototype demo retains local animation and voting', async ({page}) => {
  const pageErrors: string[] = [];
  let sockets = 0;
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('websocket', () => {sockets++;});
  await page.goto(env.origin + '/demo.html');
  await expect(page.getByRole('heading', {name: 'Giliran Naya!'})).toBeVisible();
  await page.getByRole('button', {name: 'Ketuk untuk menarik kartu'}).click();
  await page.getByRole('button', {name: 'Aku sudah cerita'}).click();
  await page.getByRole('button', {name: 'Bima'}).click();
  await page.getByRole('button', {name: 'Ayu'}).click();
  await page.getByRole('button', {name: /Lanjut ke Bima/}).click();
  await expect(page.getByRole('heading', {name: 'Giliran Bima!'})).toBeVisible();
  expect(sockets).toBe(0);
  expect(pageErrors).toEqual([]);
});
