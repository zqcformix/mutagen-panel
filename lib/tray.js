'use strict';

const { createInterface } = require('node:readline');

function sessionState(s) {
  if (s.paused) return 'paused';
  const status = s.status || '';
  if (status.startsWith('halted') || s.conflicts?.length || s.excludedConflicts ||
      [s.alpha, s.beta].some(e => e && (e.scanProblems?.length || e.transitionProblems?.length ||
        e.excludedScanProblems || e.excludedTransitionProblems))) return 'error';
  if (status === 'disconnected' || status.startsWith('connecting')) return 'connecting';
  if (s.lastError) return 'error';
  if (s.alpha?.connected === false || s.beta?.connected === false) return 'connecting';
  return status === 'watching' ? 'watching' : 'syncing';
}

function trayStatus(state) {
  if (!state.daemon || state.listError || state.versionError) {
    const text = state.versionError ? 'Mutagen 不可用' : state.listError ? '无法获取同步状态' : '守护进程未就绪';
    return { color: 'gray', text, pause: false, resume: false };
  }
  const counts = { error: 0, connecting: 0, paused: 0, syncing: 0, watching: 0 };
  for (const s of state.sessions) {
    if (!s.labels?.['mp-temp']) counts[sessionState(s)]++;
  }
  const { error, connecting, paused, syncing, watching } = counts;
  const color = error ? 'red' : connecting || paused ? 'yellow' : syncing ? 'blue' : watching ? 'green' : 'gray';
  const text = color === 'green' ? `同步正常 · ${watching} 个会话监视中` : [
    error && `错误或冲突 ${error}`, connecting && `连接中断或重连 ${connecting}`,
    paused && `已暂停 ${paused}`, syncing && `同步中 ${syncing}`, watching && `监视中 ${watching}`,
  ].filter(Boolean).join(' · ') || '没有同步会话';
  return { color, text, pause: !!(watching || syncing || connecting || error), resume: !!paused };
}

// A browser launch returns before its tab is discoverable. Keep the launch
// pending until the page connects, with a retry limit for failed launches.
function singleOpen(open, now = Date.now) {
  let busy = false;
  let quietUntil = 0;
  let loadingUntil = 0;
  async function requestOpen(manual = false) {
    const time = now();
    if (busy) return;
    if (time < quietUntil || time < loadingUntil) {
      quietUntil = time + 1500;
      return;
    }
    busy = true;
    try {
      // Manual opens may override the auto-open setting, never the burst guard.
      const result = await open(manual);
      if (result === 'launched') loadingUntil = now() + 15000;
      if (result !== 'disabled') quietUntil = now() + 1500;
    } finally { busy = false; }
  }
  requestOpen.pageConnected = () => { loadingUntil = 0; };
  return requestOpen;
}

// Private stdin/stdout of the hidden child. No shutdown or focus endpoint on HTTP.
function attachTray({ state, open, mutate, bulk, shutdown }) {
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  const input = createInterface({ input: process.stdin });
  let closing = false;
  let pending = false;
  let last;
  function update() {
    const status = trayStatus(state);
    const key = JSON.stringify(status);
    if (last !== key) { last = key; send(status); }
  }
  function quit() {
    if (closing) return;
    closing = true;
    mutate(shutdown);
  }
  input.on('close', quit);
  process.stdout.on('error', quit);
  input.on('line', async command => {
    if (closing) return;
    if (command === 'quit') return quit();
    if (command === 'open' || command === 'shortcut') return open(command === 'open');
    if (pending || !['pause', 'resume'].includes(command)) return;
    pending = true;
    try {
      const { count } = await mutate(() => bulk(command));
      send({ notice: `已${command === 'pause' ? '暂停' : '恢复'} ${count} 个同步会话` });
    } catch (error) {
      send({ notice: error.message, failed: true });
    } finally {
      pending = false;
      last = null;
      update();
    }
  });
  return update;
}

module.exports = { trayStatus, singleOpen, attachTray };
