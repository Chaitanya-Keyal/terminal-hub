// End-to-end test. Installs terminal-hub into a throwaway home, runs ttyd and server.py on spare
// ports with three fake places (two separate tmux servers and an unreachable ssh host), and drives
// the page in Chromium, on a desktop and on a phone.
//
//   cd tests && npm ci && npx playwright install chromium && npm test
//
// Needs ttyd, tmux and python3. PLAYWRIGHT (a path to playwright's index.mjs) and CHROMIUM (a
// browser executable) override the defaults.
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHub, launch, until, sleep } from './harness.mjs';

let failures = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${!ok && info ? `  (${info})` : ''}`);
  if (!ok) failures++;
};

const hub = await startHub({
  places: [
    { key: 'laptop', label: 'laptop', colour: '#7ee787' },
    { key: 'server', label: 'server', colour: '#ff7b72', tmuxConf: 'set -g status off\nset -g mouse on\n' },
  ],
  extraConfig: [`place broken broken '#8b949e' ssh hub-e2e.invalid`],
});
const { base: BASE, tmux } = hub;
const clients = place => tmux(place, 'list-clients', '-F', '#{session_name}').split('\n').filter(Boolean);
const sessions = place => tmux(place, 'list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean);
tmux('laptop', 'new-session', '-d', '-s', 'alpha');
tmux('laptop', 'new-session', '-d', '-s', 'beta');
tmux('server', 'new-session', '-d', '-s', 'gamma');

// ttyd only takes terminal connections from its own page.
const upgrade = origin => new Promise(res => {
  const req = http.request(`${BASE}/ws`, { headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', Origin: origin,
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Protocol': 'tty' } });
  req.on('upgrade', (r, sock) => { sock.destroy(); res(101); });
  req.on('response', r => { r.resume(); res(r.statusCode); });
  req.on('error', () => res(0));
  req.end();
});
check('a terminal connection from another site is refused', (await upgrade('http://evil.example')) !== 101);
check("a terminal connection from the hub's own page is accepted", (await upgrade(BASE)) === 101);
// ... and the same goes for sending files.
const send = origin => new Promise(res => {
  const req = http.request(`${BASE}/assets/send?place=laptop&name=x.txt`, { method: 'POST', headers: origin ? { Origin: origin } : {} },
    r => { r.resume(); res(r.statusCode); });
  req.on('error', () => res(0));
  req.end('x');
});
check('another site (or no page at all) can\'t send files', (await send('http://evil.example')) === 403 && (await send('')) === 403);
// ... or read a session's text.
const capture = origin => new Promise(res => {
  const req = http.request(`${BASE}/assets/capture?target=laptop:alpha`, { method: 'POST', headers: origin ? { Origin: origin } : {} },
    r => { r.resume(); res(r.statusCode); });
  req.on('error', () => res(0));
  req.end();
});
check("another site (or no page at all) can't read a session's text", (await capture('http://evil.example')) === 403 && (await capture('')) === 403);
// Where files sent to the laptop place land, and what's on its screen (wrapped lines joined).
const sent = name => join(hub.home, 'tmp-laptop', `terminal-hub-files-${process.getuid?.()}`, name);
const readSent = name => { try { return readFileSync(sent(name), 'utf8'); } catch { return null; } };
const screen = (place, s) => tmux(place, 'capture-pane', '-p', '-J', '-t', s);

const browser = await launch();
const context = options => hub.context(browser, options);
const names = page => page.locator('#sidebar .row-name').allTextContents();
// Right-click in the focused terminal: true if the page kept the browser's menu away.
const menuBlocked = (page, shiftKey = false) => page.locator('.pane.focused .xterm').evaluate((el, shiftKey) => {
  const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, shiftKey });
  el.dispatchEvent(e);
  return e.defaultPrevented;
}, shiftKey);
const row = (page, name, scope = '#sidebar') => page.locator(`${scope} .row`).filter({ has: page.locator('.row-name', { hasText: new RegExp(`^${name}$`) }) });

try {
  // ---- desktop ----------------------------------------------------------------------------
  const ctx = await context({ viewport: { width: 1280, height: 800 } });
  // Notifications: allowed (headless Chromium always says "denied"), and kept instead of shown.
  await ctx.addInitScript(() => {
    const kept = window.__notes = [];
    const keep = (title, o) => kept.push({ title, body: o?.body, tag: o?.tag });
    ServiceWorkerRegistration.prototype.showNotification = function (title, o) { keep(title, o); return Promise.resolve(); };
    const Fake = function (title, o) { keep(title, o); };
    Object.defineProperty(Fake, 'permission', { get: () => 'granted' });
    Fake.requestPermission = () => Promise.resolve('granted');
    window.Notification = /** @type {any} */ (Fake);
    // The clipboard too: what the page copies is kept.
    const copied = /** @type {any} */ (window).__copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: t => { copied.push(t); return Promise.resolve(); }, readText: () => Promise.resolve('') } });
  });
  const notes = () => page.evaluate(() => /** @type {any} */ (window).__notes.map(n => `${n.title} · ${n.body}`));
  const page = await ctx.newPage();
  page.on('pageerror', e => check(`no page errors (${e.message})`, false));
  await page.goto(BASE);
  check('desktop: the sidebar lists every session', await until(async () => (await names(page)).join() === 'alpha,beta,gamma'), (await names(page)).join());
  check('desktop: nothing open shows the empty state', await page.locator('#empty h2').isVisible());
  check('desktop: an unreachable place says so', await until(() => page.locator('.place', { hasText: 'broken' }).locator('.chip', { hasText: 'Unreachable' }).isVisible()));
  check('desktop: no key bar on a desktop', !(await page.locator('#keybar').isVisible()));

  await row(page, 'alpha').locator('.row-main').click();
  check('click opens the session', await until(() => clients('laptop').includes('alpha')), clients('laptop').join());
  check('the address follows the session', await until(() => page.url().endsWith('?arg=laptop:alpha')), page.url());
  check('the open session is highlighted', await until(() => row(page, 'alpha').evaluate(el => el.classList.contains('focused'))));
  await until(() => page.locator('.xterm-rows').evaluate(el => el.textContent.includes('$')), 4000);
  await page.keyboard.type('echo hub-$((40+2))\n');
  check('typing reaches the session', await until(() => tmux('laptop', 'capture-pane', '-p', '-t', 'alpha').includes('hub-42')));
  // A mouse drag in tmux copies like this: tmux sends the text to the terminal (OSC 52).
  const alphaClient = tmux('laptop', 'list-clients', '-t', 'alpha', '-F', '#{client_name}').split('\n')[0];
  tmux('laptop', 'set-buffer', '-w', '-t', alphaClient, 'copied-é ✓');
  check("tmux's copy reaches the clipboard", await until(async () => (await page.evaluate(() => /** @type {any} */ (window).__copied)).includes('copied-é ✓')),
    JSON.stringify(await page.evaluate(() => /** @type {any} */ (window).__copied)));

  await row(page, 'alpha').hover();
  await row(page, 'alpha').locator('.row-more').click();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.menu .menu-item', { hasText: 'Send a file' }).click()]);
  await chooser.setFiles({ name: 'shot 1.png', mimeType: 'image/png', buffer: Buffer.from('png-bytes') });
  check("\"Send a file\" puts it on the session's machine", await until(() => readSent('shot_1.png') === 'png-bytes'), String(readSent('shot_1.png')));
  check('... and types its path into the session', await until(() => screen('laptop', 'alpha').includes(sent('shot_1.png'))), screen('laptop', 'alpha'));
  await page.locator('.pane.focused .xterm textarea').evaluate(el => {
    const data = new DataTransfer();
    data.items.add(new File(['pasted'], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  check('an image pasted into a terminal is sent the same way', await until(() => readSent('image.png') === 'pasted' && screen('laptop', 'alpha').includes(sent('image.png'))));
  await page.keyboard.press('Control+U');  // clear the typed paths

  // Pictures: the page answers tmux's terminal query as one that draws Sixel, and a program in
  // tmux sends one through to it, as leaf does (tmux's passthrough; leaf turns it on itself).
  check('tmux sees that the page shows pictures', tmux('laptop', 'list-clients', '-t', 'alpha', '-F', '#{client_termfeatures}').includes('sixel'));
  const red = async (/** @type {import('playwright').Page} */ pg) => pg.locator('.pane.focused canvas.xterm-image-layer').evaluate(c => {
    const { data } = /** @type {HTMLCanvasElement} */ (c).getContext('2d').getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] < 50 && data[i + 3] > 200) return true;
    return false;
  });
  tmux('laptop', 'set-option', '-p', '-t', '=alpha:', 'allow-passthrough', 'on');
  // A red 60×12 square at row 2, column 30, wrapped for tmux to pass through (each ESC in it
  // doubled), then the cursor goes below it: tmux doesn't know it's there, and text over a picture
  // removes it (leaf keeps its text off them too).
  const square = "clear; printf '\\033[2;30H\\033Ptmux;\\033\\033Pq#1;2;100;0;0#1!60~-#1!60~\\033\\033\\\\\\033\\\\\\033[6;1H'\n";
  await page.keyboard.type(square);
  check('a Sixel picture drawn in tmux shows in the page', await until(() => red(page)));
  const glContext = await context({ viewport: { width: 1280, height: 800 } });
  await glContext.addInitScript(() => localStorage.setItem('hub.renderer', '"webgl"'));  // after the harness's "dom"
  const glPage = await glContext.newPage();
  await glPage.goto(`${BASE}/?arg=laptop:alpha`);
  await until(() => glPage.locator('.pane.focused .xterm-rows, .pane.focused canvas').first().isVisible());
  await glPage.locator('.pane.focused .xterm').click();
  await glPage.keyboard.type(square);
  check('... with the WebGL renderer too', await until(() => red(glPage)));
  // One Hindi letter by itself: what's drawn after it stays as it is without the letter.
  tmux('laptop', 'new-session', '-d', '-s', 'letter', "printf '\\033[?25lone \\u0938 letter\\nwords under it\\n'; read -r _; printf '\\033[1;5Hx'; exec sleep 600");
  await glPage.goto(`${BASE}/?arg=laptop:letter`);
  await until(() => clients('laptop').includes('letter'));
  const under = async () => {  // the rows below the letter's, after drawing them all again
    tmux('laptop', 'refresh-client', '-t', tmux('laptop', 'list-clients', '-t', 'letter', '-F', '#{client_name}'));
    await sleep(700);
    const box = /** @type {any} */ (await glPage.locator('.pane.focused .xterm-screen').boundingBox());
    return (await glPage.screenshot({ clip: { x: box.x, y: box.y + 40, width: box.width, height: box.height - 80 } })).toString('base64');
  };
  await under();
  const withLetter = await under();
  tmux('laptop', 'send-keys', '-t', 'letter', 'Enter');
  await until(() => screen('laptop', 'letter').includes('one x letter'));
  await under();
  check('a Hindi letter by itself leaves the text after it alone', withLetter === await under());
  tmux('laptop', 'kill-session', '-t', 'letter');
  await glContext.close();
  // At a 125% display scale a cell is 8.8 px wide: asked its size (as leaf asks, through tmux),
  // the page answers in whole pixels rounded down, so a picture made for it fits in its cells.
  const scaled = await context({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.25 });
  await scaled.addInitScript(() => {
    const send = WebSocket.prototype.send;
    /** @type {any} */ (window).__sent = '';
    WebSocket.prototype.send = function (d) {
      const b = new Uint8Array(/** @type {ArrayBuffer} */ (d instanceof ArrayBuffer ? d : /** @type {any} */ (d).buffer ?? d));
      if (b[0] === 48) /** @type {any} */ (window).__sent += new TextDecoder().decode(b.subarray(1));
      return send.call(this, d);
    };
  });
  const scaledPage = await scaled.newPage();
  await scaledPage.goto(`${BASE}/?arg=laptop:alpha`);
  await until(() => scaledPage.locator('.pane.focused .xterm').isVisible());
  await scaledPage.locator('.pane.focused .xterm').click();
  await scaledPage.keyboard.type("clear; printf '\\033Ptmux;\\033\\033[16t\\033\\\\'\n");
  await sleep(500);  // the page's size reaches tmux
  const [cols, rows] = tmux('laptop', 'display-message', '-p', '-t', '=alpha:', '#{pane_width} #{pane_height}').split(' ').map(Number);
  const box = await scaledPage.locator('.pane.focused .xterm-screen').evaluate(s => s.getBoundingClientRect().toJSON());
  const cell = { w: box.width / cols, h: box.height / rows };
  const want = `\x1b[6;${Math.floor(cell.h)};${Math.floor(cell.w)}t`;
  check("... and a program asking a cell's size in pixels gets whole ones that fit (here 125%)",
    (cell.w % 1 !== 0 || cell.h % 1 !== 0) && await until(async () => (await scaledPage.evaluate(() => /** @type {any} */ (window).__sent)).includes(want)),
    `${JSON.stringify(cell)} ${JSON.stringify(await scaledPage.evaluate(() => /** @type {any} */ (window).__sent.match(/\x1b\[6;[0-9;]*t/g)))}`);
  await scaled.close();
  await page.locator('.pane.focused .xterm').click();
  await page.keyboard.type('clear\n');

  await row(page, 'gamma').locator('.row-main').click();
  check('switch to another place', await until(() => clients('server').includes('gamma')), clients('server').join());
  check("right-click goes to tmux when it uses the mouse (tmux's menu)", await until(() => menuBlocked(page)));
  check("... and shift+right-click to the browser's menu", !(await menuBlocked(page, true)));

  // Links: one click opens one, and a program that uses the mouse doesn't get the click. A program's
  // own links need a line of the hub's tmux settings (only that one: the hooks have no hub-state here).
  const lctx = await context({ viewport: { width: 1280, height: 800 } });
  await lctx.addInitScript(() => {
    const opened = /** @type {any} */ (window).__opened = [];
    window.open = url => { opened.push(String(url)); return null; };
  });
  const settings = readFileSync(join(hub.home, '.local/share/terminal-hub/tmux.conf'), 'utf8').split('\n');
  writeFileSync(join(hub.home, 'links.conf'), settings.filter(l => l.includes('hyperlinks')).join('\n') + '\n');
  tmux('server', 'source-file', join(hub.home, 'links.conf'));
  // What the mouse sends the program shows on its screen (cat -v), under the links.
  writeFileSync(join(hub.home, 'links.sh'), `printf '\\033[?1002h\\033[?1006h'; clear
printf 'see https://example.com/plain here\\n'
printf 'read \\033]8;id=1;https://example.com/named\\033\\\\the docs\\033]8;;\\033\\\\ now\\n'
stty -echo -icanon; exec cat -v\n`);
  tmux('server', 'new-session', '-d', '-s', 'links', `bash ${join(hub.home, 'links.sh')}`);
  const lpage = await lctx.newPage();
  await lpage.goto(`${BASE}/?arg=server:links`);
  const opened = () => lpage.evaluate(() => /** @type {any} */ (window).__opened.join());
  const mouseSent = () => /\^\[\[<0;/.test(screen('server', 'links'));
  await until(() => lpage.locator('.pane.focused .xterm-rows').innerText().then(t => t.includes('the docs')));
  // The middle of the cell at COL, ROW of the terminal.
  const at = async (col, row) => {
    const box = /** @type {any} */ (await lpage.locator('.pane.focused .xterm-screen').boundingBox());
    const [cols, rows] = tmux('server', 'list-clients', '-t', 'links', '-F', '#{client_width} #{client_height}').split(' ').map(Number);
    return /** @type {[number, number]} */ ([box.x + (col + .5) * box.width / cols, box.y + (row + .5) * box.height / rows]);
  };
  await lpage.mouse.click(...await at(10, 0));
  check('one click opens an address in the text', await until(async () => (await opened()) === 'https://example.com/plain'), await opened());
  await lpage.mouse.move(...await at(7, 1));
  check("pointing at a program's own link shows its address", await until(() => lpage.locator('.pane.focused .term-screen').getAttribute('title').then(t => t === 'https://example.com/named')));
  await lpage.mouse.click(...await at(7, 1));
  check('... and one click opens it', await until(async () => (await opened()).endsWith(',https://example.com/named')), await opened());
  await lpage.keyboard.down('Control');
  await lpage.mouse.click(...await at(7, 1));
  await lpage.keyboard.up('Control');
  check('ctrl+click opens it once too', await until(async () => (await opened()).split(',').length === 3), await opened());
  check("the program doesn't get those clicks", !mouseSent(), screen('server', 'links'));
  await lpage.mouse.move(...await at(10, 0));
  await lpage.mouse.down();
  await lpage.mouse.move(...await at(20, 0), { steps: 4 });
  await lpage.mouse.up();
  check('a drag that starts on a link goes to the program', await until(() => /\^\[\[<0;11;1M.*\^\[\[<32;.*\^\[\[<0;21;1m/.test(screen('server', 'links'))), screen('server', 'links'));
  check('... and opens nothing', (await opened()).split(',').length === 3, await opened());
  await lpage.mouse.click(...await at(40, 0));
  check('a click beside a link goes to the program', await until(() => screen('server', 'links').includes('^[[<0;41;1M')), screen('server', 'links'));
  await lctx.close();
  tmux('server', 'kill-session', '-t', 'links');

  // The status page: commands set on the page, in one tmux session that lasts while a page shows it.
  const alive = text => { try { return execFileSync('pgrep', ['-f', '-x', text], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  const statusPanes = () => tmux('laptop', 'list-panes', '-t', '=hub-status:', '-F', '#{pane_index}').split('\n').filter(Boolean).length;
  const ran = join(hub.home, 'ran');
  const runs = () => { try { return readFileSync(ran, 'utf8').length; } catch { return 0; } };
  const s1 = await context({ viewport: { width: 1280, height: 800 } }), s2 = await context({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
  const sp = await s1.newPage();
  await sp.goto(BASE);
  await sp.locator('#sidebar .side-foot [aria-label="Add a status page"]').click();
  await sp.locator('.menu .menu-area').fill(`sleep 7301\n\nprintf x >>${ran}; echo "it's $((40 + 2))"`);
  await sp.locator('.menu .btn.primary').click();
  check('status page: its commands run side by side', await until(() => statusPanes() === 2 && alive('sleep 7301') && screen('laptop', 'hub-status:.{bottom-right}').includes("it's 42")), screen('laptop', '=hub-status:'));
  check('... in a page of its own, not a session in the list', await until(() => row(sp, 'Status').evaluate(el => el.classList.contains('focused'))) && !(await names(sp)).includes('hub-status') && sp.url().endsWith('?arg=:Status'), `${await names(sp)} ${sp.url()}`);
  check('... and the button to add one is gone', !(await sp.locator('[aria-label="Add a status page"]').isVisible()));
  check('one that ended waits', await until(() => screen('laptop', 'hub-status:.{bottom-right}').includes('ended. Enter runs it again.')) && runs() === 1, String(runs()));
  tmux('laptop', 'send-keys', '-t', 'hub-status:.{bottom-right}', 'Enter');
  check('... and Enter runs it again', await until(() => runs() === 2), String(runs()));
  const ph = await s2.newPage();
  await ph.goto(BASE);
  await row(ph, 'Status', '#home').locator('.row-main').tap();
  check('another device shows the same one', await until(() => clients('laptop').filter(s => s === 'hub-status').length === 2) && statusPanes() === 2 && alive('sleep 7301').split('\n').length === 1, clients('laptop').join());
  await s2.close();
  await sp.reload();
  check('a reload brings it back', await until(() => clients('laptop').filter(s => s === 'hub-status').length === 1 && !!alive('sleep 7301')), clients('laptop').join());
  await sp.goto('about:blank');
  check('no page open: its session and commands are gone', await until(() => !sessions('laptop').includes('hub-status') && !alive('sleep 7301')), `${sessions('laptop')} ${alive('sleep 7301')}`);
  await sp.goto(BASE);
  await until(() => statusPanes() === 2);
  await sp.locator('#sidebar .status-row').hover();
  await sp.locator('#sidebar .status-row .row-more').click();
  await sp.locator('.menu .menu-area').fill('sleep 7302');
  await sp.locator('.menu .btn.primary').click();
  check('changing the commands replaces what runs', await until(() => statusPanes() === 1 && !!alive('sleep 7302') && !alive('sleep 7301')), `${statusPanes()}`);
  await sp.locator('#sidebar .status-row').hover();
  await sp.locator('#sidebar .status-row .row-more').click();
  await sp.locator('.menu .menu-area').fill('');
  await sp.locator('.menu .btn.primary').click();
  check('with no commands it goes, and nothing is left', await until(async () => !(await sp.locator('.status-row').count()) && !(await sp.locator('#panes .pane').count())
    && !sessions('laptop').includes('hub-status') && !alive('sleep 7302') && !existsSync(join(hub.home, '.config/terminal-hub/status'))), sessions('laptop').join());
  await s1.close();
  check('the previous session stays connected in the background', clients('laptop').includes('alpha'));
  await row(page, 'alpha').locator('.row-main').click();
  check('switching back reuses the connection', await until(() => row(page, 'alpha').evaluate(el => el.classList.contains('focused'))) && clients('laptop').filter(s => s === 'alpha').length === 1);
  check("right-click is the browser's when tmux doesn't use the mouse", !(await menuBlocked(page)));

  await row(page, 'beta').locator('.row-main').click({ modifiers: ['Shift'] });
  check('shift+click opens a second pane', await until(async () => (await page.locator('#panes .pane').count()) === 2 && clients('laptop').includes('beta')));
  check('two panes show their headers', await page.locator('.pane-head').first().isVisible());
  await row(page, 'gamma').locator('.row-split').click();
  check('"open beside" adds a third pane', await until(async () => (await page.locator('#panes .pane').count()) === 3));
  await page.locator('.pane', { hasText: 'beta' }).locator('.pane-head .icon-btn').click();  // gamma has the focus
  check("one click closes a pane that isn't focused", await until(async () => (await page.locator('#panes .pane').count()) === 2, 2000));
  await page.locator('.pane', { hasText: 'gamma' }).locator('.pane-head .icon-btn').click();
  check('closing panes goes back to one', await until(async () => (await page.locator('#panes .pane').count()) === 1));

  await page.keyboard.press('Alt+ArrowDown');
  check('alt+down goes to the next session', await until(() => row(page, 'beta').evaluate(el => el.classList.contains('focused'))));
  await page.keyboard.press('Alt+Backquote');
  check('alt+` goes back to the last one', await until(() => row(page, 'alpha').evaluate(el => el.classList.contains('focused'))));
  await page.locator('.side-foot .icon-btn[title="Keyboard shortcuts"]').click();
  check("the shortcuts list tmux's keys, after the session's prefix",
    await until(async () => (await page.locator('.popover .help-sub').textContent()).replace(/\s/g, '') === 'PressCtrlbthen:'));
  const helpButton = page.locator('.side-foot .icon-btn[title="Keyboard shortcuts"]');
  await helpButton.click();
  check('the shortcuts button closes the box again', await until(async () => (await page.locator('.popover').count()) === 0, 2000));
  await helpButton.click();
  await page.keyboard.press('Escape');
  check('... and so does Esc', await until(async () => (await page.locator('.popover').count()) === 0, 2000));

  // Reordering: drag beta above alpha, in steps, as a hand would.
  const from = await row(page, 'beta').boundingBox(), to = await row(page, 'alpha').boundingBox();
  if (!from || !to) throw new Error('no rows to drag');
  const x = from.x + 40, y0 = from.y + from.height / 2, y1 = to.y + to.height / 4;
  await page.mouse.move(x, y0);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x, y0 + ((y1 - y0) * i) / 8);
  await page.mouse.up();
  check('dragging a session moves it up its group', await until(async () => (await names(page)).join() === 'beta,alpha,gamma'), (await names(page)).join());
  check('... without opening it', await row(page, 'alpha').evaluate(el => el.classList.contains('focused')) && (await page.locator('#panes .pane').count()) === 1);
  const orderFile = join(hub.home, '.config/terminal-hub/order');
  const order = () => { try { return readFileSync(orderFile, 'utf8'); } catch { return ''; } };
  check('... and the order is kept on the hub', await until(() => order().includes('p:laptop\tlaptop:beta\tlaptop:alpha\n')), JSON.stringify(order()));
  const other = await context({ viewport: { width: 1280, height: 800 } });
  const elsewhere = await other.newPage();
  await elsewhere.goto(BASE);
  check('... so another device shows it too', await until(async () => (await names(elsewhere)).join() === 'beta,alpha,gamma'), (await names(elsewhere)).join());
  await other.close();
  const renameTo = async (name, to) => {
    await row(page, name).click({ button: 'right' });
    await page.locator('.menu .menu-item', { hasText: 'Rename' }).click();
    await page.locator('.menu .create-input').fill(to);
    await page.keyboard.press('Enter');
    await until(async () => (await names(page)).includes(to));
  };
  await renameTo('beta', 'beta-2');
  check('a renamed session keeps its place', await until(async () => (await names(page)).join() === 'beta-2,alpha,gamma') && order().includes('laptop:beta-2\tlaptop:alpha'),
    `${(await names(page)).join()} / ${JSON.stringify(order())}`);
  await renameTo('beta-2', 'beta');

  // Named after its agent's conversation by hub-state, outside the page (which leaves the old name
  // in @hub-was): the open pane, the address and the order follow it.
  tmux('laptop', 'set-option', '-t', '=alpha:', '@hub-was', 'alpha');
  tmux('laptop', 'rename-session', '-t', '=alpha', 'trip-plans');
  check('a session renamed outside the page stays open, under its new name', await until(async () =>
    page.url().endsWith('?arg=laptop:trip-plans') && (await names(page)).join() === 'beta,trip-plans,gamma'), `${page.url()} ${(await names(page)).join()}`);
  check('... still attached, not "ended"', clients('laptop').includes('trip-plans') && (await page.locator('#panes .pane').count()) === 1
    && !(await page.locator('#toast').textContent()).includes('ended'));
  check('... and in its place in the order', await until(() => order().includes('laptop:beta\tlaptop:trip-plans')), JSON.stringify(order()));
  // Another session once had the same name (each new "shell" is renamed in turn): the pane follows
  // the session it shows, not the first one that had the name.
  tmux('laptop', 'new-session', '-d', '-s', 'decoy');
  tmux('laptop', 'set-option', '-t', '=decoy:', '@hub-was', 'trip-plans');
  await until(async () => (await names(page)).includes('decoy'));
  tmux('laptop', 'set-option', '-t', '=trip-plans:', '@hub-was', 'trip-plans alpha');
  tmux('laptop', 'rename-session', '-t', '=trip-plans', 'zz-trips');
  check('... the right one, when another session had that name too', await until(() => page.url().endsWith('?arg=laptop:zz-trips'))
    && !(await row(page, 'decoy').evaluate(el => el.classList.contains('focused') || el.classList.contains('open'))), page.url());
  tmux('laptop', 'kill-session', '-t', '=decoy');
  tmux('laptop', 'set-option', '-t', '=zz-trips:', '@hub-was', 'zz-trips trip-plans alpha');
  tmux('laptop', 'rename-session', '-t', '=zz-trips', 'trip-plans');
  await until(async () => page.url().endsWith('?arg=laptop:trip-plans') && (await names(page)).join() === 'beta,trip-plans,gamma');
  // "Name after": the title hook keeps the conversation's name in @hub-agent (set by hand here), and
  // `terminal-hub --name` runs the place's hub-state.
  mkdirSync(join(hub.home, 'home-laptop/.local/bin'), { recursive: true });
  symlinkSync(join(hub.home, '.local/bin/hub-state'), join(hub.home, 'home-laptop/.local/bin/hub-state'));
  tmux('laptop', 'select-pane', '-t', '=trip-plans:', '-T', 'OC | Alpha again');
  tmux('laptop', 'set-option', '-t', '=trip-plans:', '@hub-agent', 'Alpha again');
  const offers = async () => {  // once a list with it arrives
    await row(page, 'trip-plans').click({ button: 'right' });
    if (await page.locator('.menu .menu-item', { hasText: 'Name after “Alpha again”' }).isVisible()) return true;
    await page.keyboard.press('Escape');
    return false;
  };
  check("the ⋯ menu offers the conversation's name", await until(offers));
  await page.locator('.menu .menu-item', { hasText: 'Name after' }).click();
  check('"Name after" renames it, and the pane follows', await until(async () =>
    page.url().endsWith('?arg=laptop:alpha-again') && (await names(page)).join() === 'beta,alpha-again,gamma' && clients('laptop').includes('alpha-again')),
    `${page.url()} ${(await names(page)).join()}`);
  check('... in the order too', order().includes('laptop:beta\tlaptop:alpha-again'), JSON.stringify(order()));
  await row(page, 'alpha-again').click({ button: 'right' });
  check('... after which it no longer offers it', (await page.locator('.menu .menu-item', { hasText: 'Name after' }).count()) === 0);
  await page.keyboard.press('Escape');
  await renameTo('alpha-again', 'alpha');

  tmux('laptop', 'new-session', '-d', '-s', 'my notes');  // tmux allows the space; the hub can't attach to it
  check("a session the hub can't open is dimmed", await until(() => row(page, 'my notes').evaluate(el => el.classList.contains('off'))));
  await row(page, 'my notes').locator('.row-main').click();
  check('... and a click explains, without connecting', await until(async () => (await page.locator('#toast').textContent()).includes('rename it'))
    && (await page.locator('#panes .pane').count()) === 1 && !clients('laptop').includes('my notes'));
  await row(page, 'my notes').hover();
  await row(page, 'my notes').locator('.row-more').click();
  await page.locator('.menu .menu-item', { hasText: 'Rename' }).click();
  const edge = async sel => { const b = await page.locator(sel).boundingBox(); return b ? b.x + b.width : NaN; };
  check('the rename button stays inside its box', (await edge('.menu .btn')) < (await edge('.menu')), `${await edge('.menu .btn')} ${await edge('.menu')}`);
  check('rename suggests a name the hub can open', (await page.locator('.menu .create-input').inputValue()) === 'my-notes');
  await page.locator('.menu .create-input').fill('notes');
  await page.keyboard.press('Enter');
  check('the ⋯ menu renames a session', await until(() => sessions('laptop').includes('notes') && !sessions('laptop').includes('my notes'))
    && await until(async () => (await names(page)).includes('notes')), sessions('laptop').join());
  check('... which the hub can then open', await until(() => row(page, 'notes').evaluate(el => !el.classList.contains('off'))));
  await row(page, 'notes').click({ button: 'right' });
  await page.locator('.menu .menu-item', { hasText: 'Kill session' }).click();
  check('killing asks first', await page.locator('.menu .menu-text', { hasText: 'Everything running in it stops' }).isVisible() && sessions('laptop').includes('notes'));
  await page.locator('.menu .btn.danger').click();
  check('right-click opens the menu too, and it kills the session', await until(() => !sessions('laptop').includes('notes'))
    && await until(async () => !(await names(page)).includes('notes')), sessions('laptop').join());

  await page.locator('#sidebar .place', { hasText: 'server' }).locator('.icon-btn.add').click();
  check('"+" opens a name field, focused', await until(() => page.locator('.create-input').evaluate(el => el === document.activeElement)));
  await page.keyboard.type('work\n');
  check('a new session is listed at once', await until(async () => (await names(page)).includes('work'), 300));
  check('a named session is created and opened', await until(() => clients('server').includes('work')), sessions('server').join());
  await sleep(400);
  await page.keyboard.type('echo typed-$((6*7))\n');
  check('you can type into a new session straight away', await until(() => tmux('server', 'capture-pane', '-p', '-t', 'work').includes('typed-42')));
  check('the new session shows up in the list', await until(async () => (await names(page)).includes('work')));
  await page.locator('#sidebar .place', { hasText: 'server' }).locator('.icon-btn.add').click();
  await page.keyboard.press('Enter');
  check('a blank name becomes "shell"', await until(() => sessions('server').includes('shell')), sessions('server').join());

  await until(() => clients('server').includes('shell'));
  await page.locator('.pane.focused .xterm').click();
  await page.keyboard.press('Control+b');
  await page.keyboard.press('d');
  check('detaching shows a card', await until(() => page.locator('.term-card', { hasText: 'Detached' }).isVisible()));
  check("... and nothing covers its buttons (xterm's layers stay under it)", await page.locator('.term-card button', { hasText: 'Reattach' }).evaluate(b => {
    const r = b.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b;
  }));
  await page.locator('.term-card button', { hasText: 'Reattach' }).click();
  check('reattach works', await until(async () => clients('server').includes('shell') && !(await page.locator('.term-card').isVisible())));

  await row(page, 'shell').hover();
  await row(page, 'shell').locator('.row-more').click();
  await page.locator('.menu .menu-item', { hasText: 'Rename' }).click();
  await page.locator('.menu .create-input').fill('renamed');
  await page.keyboard.press('Enter');
  check('renaming the open session keeps it open, under the new name', await until(() =>
    sessions('server').includes('renamed') && clients('server').includes('renamed') && page.url().endsWith('?arg=server:renamed')), page.url());
  await page.locator('.pane.focused .xterm').click();
  await page.keyboard.press('Control+b');
  await page.keyboard.press('d');
  check('... detaching from it still reads as detached', await until(() => page.locator('.term-card', { hasText: 'Detached' }).isVisible()));
  await page.locator('.term-card button', { hasText: 'Reattach' }).click();
  check('... and it reattaches by its new name', await until(async () => clients('server').includes('renamed') && !(await page.locator('.term-card').isVisible())));

  tmux('server', 'kill-session', '-t', 'renamed');
  check('a session that ends closes its pane, with a note', await until(async () => (await page.locator('#toast').textContent()).includes('renamed ended')),
    `toast: ${await page.locator('#toast').textContent()}; panes: ${await page.locator('#panes .pane').count()}; card: ${await page.locator('.term-card').allTextContents()}`);

  // "! command" in the new-session field: the command is typed into the new session's shell.
  const add = async text => {
    await page.locator('#sidebar .place', { hasText: 'server' }).locator('.icon-btn.add').click();
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  await add('! echo ran-$((6*7))');
  check('"! command" makes a session named after its program', await until(() => sessions('server').includes('echo')), sessions('server').join());
  check('... and runs the command in its shell', await until(() => screen('server', 'echo').includes('ran-42')), screen('server', 'echo'));
  await add(`job ! echo "it's $((7*6))"`);
  check('"NAME ! command" names it, and quotes get there intact', await until(() => sessions('server').includes('job') && screen('server', 'job').includes("it's 42")),
    `${sessions('server').join()}: ${screen('server', 'job')}`);
  await until(() => clients('server').includes('job'));
  await page.locator('.pane.focused .xterm').click();
  await page.keyboard.press('Control+b');
  await page.keyboard.press('d');
  await until(() => page.locator('.term-card', { hasText: 'Detached' }).isVisible());
  await page.locator('.term-card button', { hasText: 'Reattach' }).click();
  await until(async () => clients('server').includes('job') && !(await page.locator('.term-card').isVisible()));
  await sleep(500);
  check("... reattaching doesn't run it again", screen('server', 'job').split("it's 42").length === 2, screen('server', 'job'));
  await add('job ! echo again');
  check("... and a command never goes into a session that's there already", await until(async () => ((await page.locator('.create-error').textContent()) ?? '').includes('already')));
  await page.keyboard.press('Escape');
  tmux('server', 'kill-session', '-t', 'echo');
  tmux('server', 'kill-session', '-t', 'job');
  await until(async () => (await page.locator('#panes .pane').count()) === 0);

  const bell = page.locator('.side-foot button[aria-pressed]');
  await bell.click();
  check('the bell turns notifications on', await until(async () => (await bell.getAttribute('aria-pressed')) === 'true'));
  tmux('laptop', 'set-option', '-t', 'beta', '@hub-state', 'waiting');
  // No polling here: the event stream brings the change (the page's safety poll is every 30 s).
  check('a session that needs you gets a dot, pushed to the page', await until(() => row(page, 'beta').locator('.st-waiting').isVisible(), 6000));
  check('... and a count in the title', (await page.title()).startsWith('(1)'));
  check('... and a notification', await until(async () => (await notes()).includes('beta needs you · laptop')), (await notes()).join(' | '));
  tmux('laptop', 'set-option', '-t', 'beta', '@hub-state', 'done');
  tmux('laptop', 'set-option', '-t', 'beta', '@hub-state-at', String(Math.floor(Date.now() / 1000) + 5));
  check('a finished session you haven\'t seen gets a dot', await until(() => row(page, 'beta').locator('.st-done').isVisible(), 9000));
  check('... and a notification', await until(async () => (await notes()).includes('beta is done · laptop')), (await notes()).join(' | '));
  await row(page, 'beta').locator('.row-main').click();
  check('... until you look at it', await until(async () => !(await row(page, 'beta').locator('.st-done').isVisible()), 9000));

  await page.locator('#sidebar .side-head .icon-btn').click();
  check('the sidebar hides to a rail', await until(() => page.locator('#rail').isVisible()));
  await page.locator('#rail .icon-btn').click();
  check('... and comes back', await until(() => page.locator('#sidebar').isVisible()));

  await row(page, 'gamma').locator('.row-main').click({ modifiers: ['Shift'] });
  await until(async () => (await page.locator('#panes .pane').count()) === 2);
  await page.reload();
  check('a reload brings both panes back', await until(async () => (await page.locator('#panes .pane').count()) === 2 && clients('server').includes('gamma')));
  tmux('server', 'kill-session', '-t', 'gamma');
  await sleep(300);
  await page.reload();
  await until(() => names(page).then(n => n.length > 0));
  await sleep(1500);
  check("a restored pane whose session is gone isn't recreated", !sessions('server').includes('gamma') && (await page.locator('#panes .pane').count()) === 1, sessions('server').join());
  await ctx.close();

  // ---- phone ------------------------------------------------------------------------------
  const pctx = await context({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const phone = await pctx.newPage();
  phone.on('pageerror', e => check(`no page errors on the phone (${e.message})`, false));
  await phone.goto(BASE);
  check('phone: opens on the home screen', await until(() => phone.locator('#home .row-name', { hasText: 'alpha' }).isVisible()));
  check('phone: no sidebar', !(await phone.locator('#sidebar').isVisible()));
  check('phone: each row has its ⋯ button showing', await phone.locator('#home .row .row-more').first().isVisible());
  await row(phone, 'alpha', '#home').locator('.row-main').tap();
  check('phone: a tap opens the session with a top bar', await until(() => phone.locator('#topbar b', { hasText: 'alpha' }).isVisible()));
  check('phone: the top bar has no stray text', !(await phone.locator('#topbar').textContent()).includes('undefined'));
  check('phone: the key bar fits in one row', await phone.locator('#keybar').evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.children.length === 11));
  await phone.locator('.xterm').tap();
  await phone.keyboard.type('sleep 30\n');
  await until(() => tmux('laptop', 'display', '-p', '-t', 'alpha', '#{pane_current_command}') === 'sleep', 4000);
  await phone.locator('#keybar button[title="Ctrl+C"]').tap();
  check('phone: the ^C key interrupts', await until(() => tmux('laptop', 'display', '-p', '-t', 'alpha', '#{pane_current_command}') === 'bash'));
  // The typing box: a plain field (the keyboard's autocorrect works there), Enter sends the line.
  const composeKey = phone.locator('#keybar button[title^="Type a line"]');
  await composeKey.tap();
  check('phone: the typing box opens', await until(() => phone.locator('#compose input').isVisible()));
  await phone.locator('#compose input').fill('echo typed-');
  await phone.locator('#compose input').press('Enter');
  check("phone: the keyboard's Enter types the text in, without pressing Enter", await until(() => screen('laptop', 'alpha').includes('echo typed-')) &&
    !(await until(() => screen('laptop', 'alpha').includes('\ntyped-'), 800)), screen('laptop', 'alpha'));
  check('phone: ... and the box stays open, empty', (await phone.locator('#compose input').inputValue()) === '' && await phone.locator('#compose input').isVisible());
  await phone.locator('#compose input').fill('$((40+2))');
  await phone.locator('#compose button[title="Enter"]').tap();
  check('phone: the Enter button types the rest, then presses Enter', await until(() => screen('laptop', 'alpha').includes('\ntyped-42')), screen('laptop', 'alpha'));
  check('phone: the box also has a new-line (Alt+Enter) button', await phone.locator('#compose button[title^="New line"]').isVisible());
  tmux('laptop', 'new-session', '-d', '-s', 'delta');  // the list changes, and the page redraws
  check('phone: ... and the box survives the page redrawing', await until(() => phone.locator('#home .row-name', { hasText: 'delta' }).count().then(n => n > 0)) &&
    await phone.locator('#compose input').isVisible() && (await composeKey.getAttribute('class'))?.includes('on'));
  tmux('laptop', 'kill-session', '-t', 'delta');
  await composeKey.tap();
  check('phone: the key closes it again', await until(async () => !(await phone.locator('#compose').isVisible())));
  // Select text: the session's text in a plain text box, where the phone's own selection works.
  await phone.locator('#topbar .select').tap();
  check('phone: "Select text" shows the session\'s text', await until(async () => (await phone.locator('.select-text').inputValue()).includes('typed-42')));
  check('phone: ... read from the session, not just the screen', !(await phone.locator('.select-head small').textContent()).includes('Only'));
  await phone.locator('.select-head .icon-btn').tap();
  check('phone: ... and it closes', await until(async () => (await phone.locator('.select-sheet').count()) === 0));
  await phone.locator('#topbar .back').tap();
  check('phone: back returns to the list', await until(() => phone.locator('#home').isVisible()));
  check('phone: the list offers to continue', await until(() => phone.locator('.continue', { hasText: 'alpha' }).isVisible()));
  await row(phone, 'beta', '#home').locator('.row-main').tap();
  check('phone: the top bar offers the last session', await until(() => phone.locator('.last-btn', { hasText: 'alpha' }).isVisible()));
  await phone.locator('.last-btn').tap();
  check('phone: one tap switches back', await until(() => phone.locator('#topbar b', { hasText: 'alpha' }).isVisible()));
  await phone.goBack();
  check("phone: the browser's back goes to the list", await until(() => phone.locator('#home').isVisible()));
  const homeNames = async () => (await phone.locator('#home .place', { hasText: 'laptop' }).locator('.row-name').allTextContents());
  check('phone: the list has the order dragged on the desktop', await until(async () => (await homeNames()).join() === 'beta,alpha'), (await homeNames()).join());
  // Hold alpha a moment, then drag it above beta (touch events, as a finger makes them).
  await row(phone, 'alpha', '#home').locator('.row-main').evaluate(async (el, beta) => {
    const t = y => new Touch({ identifier: 1, target: el, clientX: 60, clientY: y });
    const fire = (type, y) => el.dispatchEvent(new TouchEvent(type, {
      touches: type === 'touchend' ? [] : [t(y)], changedTouches: [t(y)], bubbles: true, cancelable: true }));
    const y0 = el.getBoundingClientRect().top + 10, y1 = /** @type {Element} */ (beta).getBoundingClientRect().top + 4;
    fire('touchstart', y0);
    await new Promise(r => setTimeout(r, 500));
    for (let i = 1; i <= 5; i++) fire('touchmove', y0 + ((y1 - y0) * i) / 5);
    fire('touchend', y1);
  }, await row(phone, 'beta', '#home').elementHandle());
  check('phone: holding a session, then dragging it, moves it', await until(async () => (await homeNames()).join() === 'alpha,beta'), (await homeNames()).join());
  check('phone: ... without opening it', await phone.locator('#home').isVisible());
  await phone.locator('#home .place', { hasText: 'laptop' }).locator('.icon-btn.add').tap();
  await phone.locator('.create-input').fill('m1');
  await phone.locator('.create .btn.primary').tap();
  check('phone: a new named session opens', await until(() => phone.locator('#topbar b', { hasText: 'm1' }).isVisible() && sessions('laptop').includes('m1')));
  await phone.locator('#topbar .more').tap();
  check("phone: the top bar's ⋯ opens the session's menu", await until(() => phone.locator('.menu-sheet .menu-item', { hasText: 'Kill session' }).isVisible()));
  await phone.locator('.menu-sheet .menu-item', { hasText: 'Kill session' }).tap();
  await phone.locator('.menu-sheet .btn.danger').tap();
  check('phone: killing the open session goes back to the list', await until(async () => !sessions('laptop').includes('m1') && await phone.locator('#home').isVisible()),
    `sessions: ${sessions('laptop').join()}; home: ${await phone.locator('#home').isVisible()}; toast: ${await phone.locator('#toast').textContent()}; menu: ${await phone.locator('.menu-sheet').allTextContents()}`);
  await row(phone, 'alpha', '#home').locator('.row-main').tap();
  await until(() => phone.locator('#topbar b', { hasText: 'alpha' }).isVisible() && clients('laptop').includes('alpha'));
  tmux('laptop', 'kill-session', '-t', 'alpha');
  await until(() => phone.locator('#home').isVisible());
  await sleep(1500);
  check("phone: a session that ends goes back to the list, and isn't made again", (await phone.locator('#home').isVisible()) && !sessions('laptop').includes('alpha'), sessions('laptop').join());
  await phone.locator('.home-head .icon-btn').tap();
  const before = await phone.locator('.stepper .value').textContent();
  await phone.locator('.stepper .icon-btn').last().tap();
  check('phone: settings change the text size', await until(async () => Number(await phone.locator('.stepper .value').textContent()) === Number(before) + 1));
  await pctx.close();

  // ---- categories, icons, and a slow place: a second hub with its own config ----------------
  const extra = mkdtempSync(join(tmpdir(), 'hub-slow-'));
  mkdirSync(join(extra, 'tmux'), { mode: 0o700 });
  writeFileSync(join(extra, 'slow.sh'), `#!/bin/bash\n[ -e ${extra}/slow ] && sleep 3\n` +
    `exec env -u TMUX -u TMUX_PANE TMUX_TMPDIR=${extra}/tmux HOME=${extra} bash -c "$1"\n`, { mode: 0o755 });
  // The work rule names an unusual folder: */work/* would match CI's temp folder (/home/runner/work/...).
  const hub2 = await startHub({
    places: [{ key: 'laptop', label: 'laptop', colour: '#7ee787' }, { key: 'server', label: 'server', colour: '#ff7b72' }],
    extraConfig: [`place slow slow '#d2a8ff' via ${extra}/slow.sh`, 'icon laptop laptop', 'icon server 🚀',
      `category work Work briefcase '*/hub-e2e-work/*'`, `category bots Bots bot 'server:bot*'`],
  });
  try {
    const workDir = join(hub2.home, 'home-laptop', 'hub-e2e-work', 'api');
    mkdirSync(workDir, { recursive: true });
    hub2.tmux('laptop', 'new-session', '-d', '-s', 'api', '-c', workDir);
    hub2.tmux('laptop', 'new-session', '-d', '-s', 'notes');
    hub2.tmux('server', 'new-session', '-d', '-s', 'bot1');
    hub2.tmux('server', 'new-session', '-d', '-s', 'logs');
    const ctx2 = await hub2.context(browser, { viewport: { width: 1280, height: 800 } });
    const pg = await ctx2.newPage();
    pg.on('pageerror', e => check(`no page errors with categories (${e.message})`, false));
    await pg.goto(hub2.base);
    const order = async () => (await pg.locator('#sidebar .group-name').allTextContents()).join();
    const group = name => pg.locator('#sidebar .group').filter({ has: pg.locator('.group-name', { hasText: new RegExp(`^${name}$`) }) });
    check('categories come first, then the places', await until(async () => (await order()) === 'Work,Bots,laptop,server,slow'), await order());
    check('a folder rule puts a session in its category, which shows its place',
      await group('Work').locator('.row', { hasText: 'api' }).locator('.row-place', { hasText: 'laptop' }).isVisible());
    check('its place keeps the other sessions', (await group('laptop').locator('.row-name').allTextContents()).join() === 'notes');
    check('places show their icons: a Lucide one, or an emoji',
      (await group('laptop').locator('.group-head .pmark svg').count()) === 1 && (await group('server').locator('.group-head .emoji').textContent()) === '🚀');

    // A category's "+": a new session on its sessions' machine, in the folder their shells share
    // now (web starts at home, then goes into its project), in that category.
    const shared = join(hub2.home, 'home-laptop', 'hub-e2e-work');
    mkdirSync(join(shared, 'web'));
    hub2.tmux('laptop', 'new-session', '-d', '-s', 'web', '-c', join(hub2.home, 'home-laptop'));
    hub2.tmux('laptop', 'set-option', '-t', '=web:', '@hub-category', 'work');
    await until(() => hub2.tmux('laptop', 'display-message', '-p', '-t', '=web:', '#{pane_current_command}') === 'bash');
    hub2.tmux('laptop', 'send-keys', '-t', '=web:', `cd '${join(shared, 'web')}'`, 'Enter');
    check('a category on one machine has a "+"', await until(async () =>
      (await group('Work').locator('.row-name').allTextContents()).join() === 'api,web' && (await group('Work').locator('.group-head .add').count()) === 1));
    await group('Work').locator('.group-head .add').click();
    check('... which says where the session starts', await until(async () => (await pg.locator('#sidebar .group.category .create-where').textContent())?.includes('hub-e2e-work')));
    await pg.locator('.create-input').fill('more');
    await pg.keyboard.press('Enter');
    check('... and starts it there, in the category', await until(async () =>
      hub2.tmux('laptop', 'display-message', '-p', '-t', '=more:', '#{session_path}') === shared
        && hub2.tmux('laptop', 'show-options', '-v', '-t', '=more:', '@hub-category') === 'work'
        && (await group('Work').locator('.row-name').allTextContents()).join() === 'api,more,web'),
      hub2.tmux('laptop', 'display-message', '-p', '-t', '=more:', '#{session_path}'));
    hub2.tmux('laptop', 'kill-session', '-t', '=more');
    hub2.tmux('laptop', 'kill-session', '-t', '=web');
    hub2.tmux('server', 'set-option', '-t', '=bot1:', '@hub-category', 'work');
    check('a category across machines has none', await until(async () =>
      (await group('Work').locator('.row-name').allTextContents()).join() === 'api,bot1' && !(await group('Work').locator('.group-head .add').count())));
    hub2.tmux('server', 'set-option', '-u', '-t', '=bot1:', '@hub-category');
    await until(async () => (await order()) === 'Work,Bots,laptop,server,slow' && (await group('Work').locator('.row-name').allTextContents()).join() === 'api');

    await group('Work').locator('.group-toggle').click();
    check('a group collapses to a count', await until(async () =>
      !(await group('Work').locator('.row').count()) && (await group('Work').locator('.group-count').textContent()) === '1'));
    await pg.reload();
    check('... and stays collapsed after a reload', await until(async () => (await group('Work').locator('.group-toggle').getAttribute('aria-expanded')) === 'false'));
    await group('Work').locator('.group-toggle').click();
    await group('laptop').locator('.group-toggle').focus();
    await pg.keyboard.press('Enter');
    check('collapsing from the keyboard keeps the focus on the group', await until(async () =>
      (await group('laptop').locator('.group-toggle').getAttribute('aria-expanded')) === 'false'
        && await pg.evaluate(() => document.activeElement?.getAttribute('data-k')) === 'p:laptop'));
    await group('laptop').locator('.icon-btn.add').click();
    check('"+" on a collapsed place opens it, with the name field', await until(() => pg.locator('.create-input').evaluate(el => el === document.activeElement)));
    await pg.keyboard.press('Escape');

    const menuFor = async name => {
      const r = pg.locator('#sidebar .row').filter({ has: pg.locator('.row-name', { hasText: new RegExp(`^${name}$`) }) });
      await r.hover();
      await r.locator('.row-more').click();
      await pg.locator('.menu .menu-item', { hasText: 'Move to category' }).click();
    };
    await menuFor('notes');
    await pg.locator('.menu .menu-item', { hasText: 'Work' }).click();
    check('the ⋯ menu moves a session into a category', await until(async () => (await group('Work').locator('.row-name').allTextContents()).join() === 'api,notes'));
    await menuFor('bot1');
    await pg.locator('.menu .menu-item', { hasText: 'No category' }).click();
    check('... and "No category" takes one out, even one a rule put in', await until(async () =>
      (await order()) === 'Work,laptop,server,slow' && (await group('server').locator('.row-name').allTextContents()).join() === 'bot1,logs')
      && hub2.tmux('server', 'show-options', '-v', '-t', '=bot1:', '@hub-category') === '-', await order());

    // Categories made on the page: from a session's menu, then edited from the category's own.
    check("a category from the config has no ⋯ (it's changed there)", !(await group('Work').locator('.group-more').count()));
    await menuFor('logs');
    await pg.locator('.menu .menu-item', { hasText: 'New category' }).click();
    await pg.locator('.menu .create-input').fill('Website');
    await pg.locator('.menu .icon-pick[title="globe"]').click();
    await pg.locator('.menu .btn.primary', { hasText: 'Create' }).click();
    check('a category can be made on the page, with the session in it', await until(async () =>
      (await order()) === 'Work,Website,laptop,server,slow' && (await group('Website').locator('.row-name').allTextContents()).join() === 'logs'), await order());
    check('... kept beside the config, with an icon and a rule for its folder',
      /^website\tWebsite\tglobe\t(\/[^\t]+)\t\1\/\*\n$/.test(readFileSync(join(hub2.home, '.config/terminal-hub/categories'), 'utf8'))
        && await group('Website').locator('.group-head .cat-mark svg').count() === 1,
      JSON.stringify(readFileSync(join(hub2.home, '.config/terminal-hub/categories'), 'utf8')));
    const categoryMenuOf = async name => {
      await group(name).locator('.group-head').hover();
      await group(name).locator('.group-more').click();
    };
    await categoryMenuOf('Website');
    await pg.locator('.menu .menu-item', { hasText: 'Rename' }).click();
    await pg.locator('.menu .create-input').fill('Site');
    await pg.locator('.menu .btn.primary', { hasText: 'Save' }).click();
    check("... renamed from its own ⋯", await until(async () => (await order()) === 'Work,Site,laptop,server,slow'), await order());
    await categoryMenuOf('Site');
    await pg.locator('.menu .menu-item', { hasText: 'Delete category' }).click();
    await pg.locator('.menu .btn.danger').click();
    check('... and deleted, its sessions back in their places', await until(async () =>
      (await order()) === 'Work,laptop,server,slow' && (await group('server').locator('.row-name').allTextContents()).join() === 'bot1,logs'), await order());

    // Dragging a session into a category, back to its place, and (not) to another place. AT gives
    // where to let go; it's asked once the drag is on, when empty categories show too.
    const rowOf = name => pg.locator('#sidebar .row').filter({ has: pg.locator('.row-name', { hasText: new RegExp(`^${name}$`) }) });
    const dragRow = async (name, at) => {
      const b = await rowOf(name).boundingBox();
      if (!b) throw new Error(`no row ${name}`);
      const x = b.x + 40, y = b.y + b.height / 2;
      await pg.mouse.move(x, y);
      await pg.mouse.down();
      await pg.mouse.move(x, y + 8);
      const to = await at();
      for (let i = 1; i <= 10; i++) await pg.mouse.move(x, y + 8 + ((to - y - 8) * i) / 10);
      await pg.mouse.up();
    };
    const top = async loc => (await loc.boundingBox())?.y ?? 0;
    const categoryOf = name => hub2.tmux('server', 'show-options', '-v', '-t', `=${name}:`, '@hub-category');
    const rowsIn = async name => (await group(name).locator('.row-name').allTextContents()).join();
    await dragRow('logs', async () => (await top(rowOf('notes'))) + 3);
    check('dragging a session into a category moves it there, where you let go', await until(async () =>
      (await rowsIn('Work')) === 'api,logs,notes' && categoryOf('logs') === 'work'), `${await rowsIn('Work')} / ${categoryOf('logs')}`);
    await dragRow('logs', async () => (await top(rowOf('bot1'))) + 30);
    check('... and dragging it to its own place takes it out of the category', await until(async () =>
      (await rowsIn('server')) === 'bot1,logs' && categoryOf('logs') === '-'), `${await rowsIn('server')} / ${categoryOf('logs')}`);
    await dragRow('notes', async () => (await top(rowOf('bot1'))) + 5);
    await sleep(800);
    check("... but not to another place: sessions don't move between machines",
      (await rowsIn('Work')) === 'api,notes' && hub2.tmux('laptop', 'show-options', '-v', '-t', '=notes:', '@hub-category') === 'work', await rowsIn('Work'));
    await dragRow('bot1', async () => (await top(group('Bots').locator('.group-head'))) + 12);
    check('an empty category shows while dragging, to drop into', await until(async () =>
      (await order()) === 'Work,Bots,laptop,server,slow' && (await rowsIn('Bots')) === 'bot1' && categoryOf('bot1') === 'bots'), `${await order()} / ${categoryOf('bot1')}`);

    writeFileSync(join(extra, 'slow'), '');  // the slow place now takes 3 s to answer
    await sleep(2500);                       // so every list is stale
    const ms = await pg.evaluate(async () => { const t = performance.now(); await fetch('/assets/sessions.json', { cache: 'no-store' }); return performance.now() - t; });
    check("a slow place doesn't hold up the list", ms < 1500, `${Math.round(ms)} ms`);
    rmSync(join(extra, 'slow'));

    const src = await pg.locator('script[type=module][src]').getAttribute('src') ?? '';
    const res = await fetch(hub2.assets + src.replace(/^\/assets/, ''), { headers: { 'Accept-Encoding': 'gzip' } });
    check("the page's files have versioned URLs that browsers keep, gzipped",
      /^\/assets\/v\/[0-9a-f]{12}\/app\.js$/.test(src) && /immutable/.test(res.headers.get('cache-control') ?? '')
        && res.headers.get('content-encoding') === 'gzip' && (await res.text()).includes('function render'), src);

    const pctx2 = await hub2.context(browser, { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    const ph = await pctx2.newPage();
    await ph.goto(hub2.base);
    check('phone: categories head the home screen too', await until(async () => (await ph.locator('#home .group-name').first().textContent()) === 'Work'));
  } finally {
    hub2.close();
    rmSync(extra, { recursive: true, force: true });
  }
} finally {
  await browser.close();
  hub.close();
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
