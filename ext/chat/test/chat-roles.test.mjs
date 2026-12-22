import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePresenceKey, presenceKey } from '../../../public/presence.js';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { openStation, skip } from './station.mjs';

test('chat roles: a message to a role reaches the stations that have it, and one tap sends', { timeout: 60_000, skip }, async (t) => {
  const { base, bus, page } = await openStation(t);
  const send = (text, to, station = 'cam') => bus.request('chat/@command/send', { text, author: 'Ada', station, ...(to && { to }) });
  const lines = () => page.eval(`[...document.querySelectorAll('.toast.notice:not(.out) .notice-text')].map((n) => n.textContent)`);
  const showing = (want, what) => until(async () => JSON.stringify(await lines()) === JSON.stringify(want), { what, interval: 50, timeout: 8000 }).catch(async (err) => assert.fail(`${err.message}; shown: ${JSON.stringify(await lines())}; ${page.errors()}`));

  await assert.rejects(send('to nobody', 'chef'), (err) => err.code === 'invalid' && /chef/.test(err.message));

  // No role yet: only what is for everyone. Then the role, from the top bar, brings what was said to it.
  await page.navigate(`${base}`);
  await until(() => page.eval(`!!document.querySelector('.who-roles')`), { what: 'the role button' });
  await send('blackout at the end', 'lights');
  await send('mic 3 is noisy', 'sound');
  await send('five minutes');
  await showing(['five minutes'], 'the message to everyone');
  const pick = async (index) => {
    await wait(450); // a picker just dismissed does not reopen
    await page.eval(`document.querySelector('.who-roles').click()`);
    await until(() => page.eval(`document.querySelectorAll('.picker:popover-open .picker-item').length === 7`), { what: 'the role menu' });
    await page.eval(`document.querySelectorAll('.picker:popover-open .picker-item')[${index}].click()`);
  };
  await pick(3);
  await showing(['blackout at the end', 'five minutes'], 'the one to lights');
  await page.shot('chat-role');
  const tokens = new Set();
  bus.alive('presence/**', (key, alive) => (alive ? tokens.add(key) : tokens.delete(key)));
  const rolesHere = () => [...tokens].map(parsePresenceKey).map((p) => p.roles.join('+')).join();
  await until(() => rolesHere() === 'lights', { what: 'the role in the presence token' });
  await pick(2);
  await until(() => rolesHere() === 'sound+lights', { what: 'both roles in one token' });
  await showing(['blackout at the end', 'mic 3 is noisy', 'five minutes'], 'all three');

  // The sender's side: the roles others have, one tap, and a warning when the last one leaves.
  const leave = bus.token(presenceKey('worship', 'other', 'Cyril', ['camera']));
  await page.navigate(`${base}/panel.html?panel=chat/chat`);
  const roleChips = () => page.eval(`[...document.querySelectorAll('.chat-to:not([hidden]) [data-role]')].map((b) => b.dataset.role + (b.classList.contains('gone') ? '!' : '') + ':' + b.title)`);
  await until(async () => (await roleChips()).includes('camera:Cyril'), { what: 'the camera chip' });
  assert.equal((await roleChips()).length, 2, 'everyone and the camera');
  await page.eval(`document.querySelector('.chat-to [data-role=camera]').click()`);
  const last = async () => [...(await bus.kv.fetchAll('chat/message/*')).values()].sort((a, b) => a.time - b.time).at(-1);
  await page.eval(`document.querySelector('[data-preset=standby]').click()`);
  await until(async () => (await last()).to === 'camera', { what: 'the one-tap message' });
  assert.equal((await last()).level, 'warn');
  assert.match((await last()).text, /^(Stand by|Pripraviť)$/);
  await page.shot('chat-send');

  leave();
  await until(async () => (await roleChips()).some((c) => c.startsWith('camera!')), { what: 'the camera has left' });
  await page.eval(`document.querySelector('[data-preset=problem]').click()`);
  await until(() => page.eval(`[...document.querySelectorAll('.toast.warn')].some((n) => /Camera|Kamera/.test(n.textContent)) && !document.querySelector('[data-preset=go]').disabled`), { what: 'the warning' });

  // Back to everyone, typed.
  await page.eval(`(() => {
    document.querySelector('.chat-to [data-role=""]').click();
    const i = document.querySelector('.chat-input');
    i.value = 'thanks';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  await until(async () => (await last()).text === 'thanks', { what: 'the typed message' });
  assert.equal((await last()).to, undefined);
  assert.equal((await last()).level, undefined);
  assert.equal(await page.eval(`document.querySelector('.chat-input').value`), '');
  assert.deepEqual(page.errors(), []);
  page.close();
});
