import assert from 'node:assert/strict';
import test from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { openStation, skip } from './station.mjs';

test(
  'chat popup: a message stands over any panel until it is seen, and its sender learns who saw it',
  { timeout: 60_000, skip },
  async (t) => {
    const { base, bus, page } = await openStation(t);
    await page.addInitScript(`localStorage.setItem('studio.station', 'foh'); localStorage.setItem('studio.name', 'Bob');`);

    const send = (text, station = 'cam', author = 'Ada') => bus.request('chat/@command/send', { text, author, station });
    const seen = async (key) => (await bus.kv.fetch(key))?.seen;
    const lines = () => page.eval(`[...document.querySelectorAll('.toast.notice:not(.out) .notice')].map((n) => n.querySelector('b').textContent + ': ' + n.querySelector('.notice-text').textContent)`);
    const showing = (want, what) => until(async () => JSON.stringify(await lines()) === JSON.stringify(want), { what, interval: 50 }).catch(async (err) => assert.fail(`${err.message}; shown: ${JSON.stringify(await lines())}; ${page.errors()}`));
    // Resolves once the new page is there, so nothing below looks at the old one.
    const reload = async () => {
      await page.eval(`(window.old = true)`);
      await page.reload();
      await until(() => page.eval(`!window.old && document.querySelectorAll('.sb-right .who-chip').length > 0`), { what: 'the shell again' });
    };
    const press = () => page.eval(`document.querySelector('.toast.notice:not(.out) .toast-action').click()`);

    // Said before this station opened: it is still news. Its own words are not.
    const before = await send('camera 2 is down');
    await send('mine', 'foh', 'Bob');
    await page.navigate(base);
    await showing(['Ada: camera 2 is down'], 'the message from before');

    // Another one joins the same popup, and the keyboard stays where it was.
    await page.eval(`(() => { const i = Object.assign(document.createElement('input'), { id: 'probe' }); document.body.append(i); i.focus(); })()`);
    const second = await send('<b>stand by</b>');
    await showing(['Ada: camera 2 is down', 'Ada: <b>stand by</b>'], 'both messages');
    assert.equal(await page.eval(`document.querySelectorAll('.toast.notice').length`), 1);
    assert.equal(await page.eval(`document.activeElement.id`), 'probe');
    await page.shot('chat-popup');

    // It does not time out, and a reload does not lose it.
    await wait(5000);
    assert.equal((await lines()).length, 2);
    await reload();
    await showing(['Ada: camera 2 is down', 'Ada: <b>stand by</b>'], 'both after a reload');

    // Seen: gone here, told to the sender, and still gone after a reload.
    await wait(450);
    await press();
    await showing([], 'no popup');
    await until(async () => (await seen(before))?.foh === 'Bob' && (await seen(second))?.foh === 'Bob', { what: 'seen in the records' });
    await reload();
    await wait(700);
    assert.deepEqual(await lines(), []);

    // A press just as a message lands does not claim that one was read.
    await send('first');
    await showing(['Ada: first'], 'the first');
    await wait(450);
    const late = await page.eval(`(async () => {
      const { bus } = await import('/bus-client.js');
      const key = await bus.request('chat/@command/send', { text: 'late', author: 'Ada', station: 'cam' });
      while (document.querySelectorAll('.notice').length < 2) await new Promise((r) => setTimeout(r, 5));
      document.querySelector('.toast.notice .toast-action').click();
      return key;
    })()`);
    await showing(['Ada: late'], 'the late one, still up');
    assert.equal(await seen(late), undefined);

    // Cleared history takes the popup with it.
    await bus.request('chat/@command/clear');
    await showing([], 'nothing after a clear');

    // The sender's panel names who has seen it; a panel page, which may be on a projector, pops up nothing.
    const own = await send('lights ready?', 'foh', 'Bob');
    await bus.request('chat/@command/seen', { keys: [own], station: 'cam', name: 'Ada' });
    await send('for the operators only');
    await page.navigate(`${base}/panel.html?panel=chat/chat`);
    await until(() => page.eval(`[...document.querySelectorAll('.chat-seen')].some((n) => !n.hidden && n.textContent.includes('Ada'))`), { what: 'who has seen it' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.chat-msg')].some((n) => n.textContent.includes('for the operators only'))`), true);
    assert.equal(await page.eval(`document.querySelectorAll('.toast.notice').length`), 0);
    await page.shot('chat-seen');
    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
