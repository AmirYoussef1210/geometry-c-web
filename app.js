import { Command, importKey, KeyBox, parsePairingCode } from './keybox.js?v=4';
import { forgetKey, loadKey, saveKey } from './keystore.js?v=4';
import { ElmSession, explain, hasBatteryData, NO_READING, ObdAdapter } from './obd.js?v=4';
import { describe, sleep } from './util.js?v=4';

const $ = (id) => document.getElementById(id);
const bluetooth = navigator.bluetooth;
const keyButtons = [...document.querySelectorAll('[data-command]')];
const labels = new Map(keyButtons.map((b) => [b, b.textContent]));

const state = {
  setup: false,
  demo: localStorage.getItem('demo') === 'yes',
  adapter: null, // chosen anew on every visit: browsers ask each time
  obd: { text: '', tone: '' },
  reading: NO_READING,
  key: null,
  box: null,
  choosing: false,
  offerAll: false, // after a try with the short device list
  pressing: null,
  confirming: null, // the button waiting for its second tap
  keyNote: { text: '', tone: '' },
};

// ------------------------------------------------------------------ screen

for (let i = 0; i < 20; i++) $('bar').append(document.createElement('i'));

function note(element, { text, tone }) {
  // Only touch the text when it changes, so screen readers don't repeat it.
  if (element.textContent !== text) element.textContent = text;
  element.className = `status ${tone}`;
}

function render() {
  const s = state;
  const r = s.reading;
  $('home').hidden = s.setup;
  $('setup').hidden = !s.setup;
  $('demoTag').hidden = !s.demo;
  $('noBluetooth').hidden = Boolean(bluetooth);

  const percent = r.charge === null ? null : Math.round(r.charge);
  $('chargeNumber').textContent = percent ?? '--';
  $('charge').setAttribute('aria-label', percent === null ? 'Battery level unknown' : `Battery ${percent} percent`);
  const filled = Math.round((r.charge ?? 0) / 5);
  [...$('bar').children].forEach((cell, i) => cell.classList.toggle('on', i < filled));
  $('bar').classList.toggle('low', r.charge !== null && r.charge < 15);
  const [low, high] = [Math.min(...r.temperatures), Math.max(...r.temperatures)];
  $('temperature').textContent = !r.temperatures.length ? '--' : low === high ? `about ${low} °C` : `about ${low} to ${high} °C`;
  $('modules').textContent = r.weakestAh === null || r.strongestAh === null ? '--'
    : `${Math.round(r.weakestAh)} / ${Math.round(r.strongestAh)} Ah`;
  $('cells').textContent = r.cells ?? '--';
  $('aux').textContent = r.auxVolts === null ? '--' : `${r.auxVolts.toFixed(1)} V`;
  note($('obdStatus'), s.obd);
  $('connectObd').hidden = s.demo || Boolean(s.adapter) || !bluetooth;
  $('connectObdAll').hidden = $('connectObd').hidden || !s.offerAll;
  $('connectObd').disabled = $('connectObdAll').disabled = $('connectBox').disabled = s.choosing;

  const ready = (s.demo || Boolean(s.key && s.box)) && !s.pressing;
  for (const b of keyButtons) {
    b.disabled = !ready;
    b.classList.toggle('working', s.pressing === b);
    b.classList.toggle('confirm', s.confirming === b);
    b.textContent = s.confirming === b ? `Tap again: ${labels.get(b).toLowerCase()}` : labels.get(b);
  }
  $('connectBox').hidden = s.demo || !s.key || Boolean(s.box) || !bluetooth;
  note($('keyStatus'), s.pressing ? { text: 'Talking to the key box…', tone: '' }
    : s.keyNote.text ? s.keyNote
    : !s.key && !s.demo ? { text: 'Pair the key box in Setup to use these buttons.', tone: '' }
    : { text: '', tone: '' });

  $('paired').hidden = !s.key;
  $('pairForm').hidden = Boolean(s.key);
  $('demo').checked = s.demo;
}

function update(changes) {
  Object.assign(state, changes);
  render();
}

/** Opens the browser's Bluetooth list. Null when closed without a choice. */
async function choose(kind, showAll = false) {
  log(`list opened: ${kind.name}${showAll ? ', all devices' : ''}`);
  update({ choosing: true });
  try {
    const device = await kind.choose(bluetooth, log, showAll);
    log('device chosen');
    return { device };
  } catch (e) {
    const reason = describe(e);
    log(`nothing chosen: ${reason}`);
    return { problem: /NotFoundError|cancel/i.test(reason) ? 'Nothing was chosen.' : reason };
  } finally {
    update({ choosing: false });
  }
}

// ------------------------------------------------------------ battery data

const logLines = [];
function log(line) {
  logLines.push(`${new Date().toTimeString().slice(0, 8)} ${line}`);
  if (logLines.length > 300) logLines.shift();
}

let readingRun = 0; // a newer run makes older loops stop

function stopReading() {
  readingRun++;
  state.adapter?.disconnect();
}

function startReading() {
  stopReading();
  const run = readingRun;
  const current = () => run === readingRun;
  update({ reading: NO_READING, obd: { text: '', tone: '' } });
  if (state.demo) demoReadings(current);
  else if (state.adapter) readForever(state.adapter, current);
}

async function readForever(adapter, current) {
  while (current()) {
    update({ obd: { text: 'Connecting to the adapter…', tone: '' } });
    try {
      const session = new ElmSession(await adapter.connect(), log);
      await session.start();
      while (current()) {
        const { reading, last } = await session.readAll();
        if (!current()) return;
        update({
          reading,
          obd: hasBatteryData(reading) ? { text: 'Reading from the car', tone: 'good' } : { text: explain(last), tone: 'warn' },
        });
        await sleep(5000);
      }
    } catch (e) {
      log(`! ${describe(e)}`);
      if (!current()) return;
      adapter.disconnect();
      // Old numbers must not look current once the link is gone.
      update({ reading: NO_READING, obd: { text: describe(e), tone: 'bad' } });
    }
    await sleep(5000);
  }
}

async function demoReadings(current) {
  for (let charge = 72.4; current(); charge = Math.max(5, charge - 0.1)) {
    update({
      obd: { text: 'Made-up data, not from your car', tone: 'warn' },
      reading: { charge, temperatures: [24, 25, 26, 25, 24, 23], cells: 102, weakestAh: 183, strongestAh: 185, auxVolts: 12.9 },
    });
    await sleep(3000);
  }
}

async function connectObd(showAll) {
  update({ offerAll: true, obd: { text: 'Waiting for you to pick the adapter in the list…', tone: '' } });
  const { device, problem } = await choose(ObdAdapter, showAll);
  if (problem) return update({ obd: { text: problem, tone: 'bad' } });
  state.adapter = device;
  startReading();
}
$('connectObd').onclick = () => connectObd(false);
$('connectObdAll').onclick = () => connectObd(true);

// Let go of the adapter in the background, so the page never keeps the car awake.
document.addEventListener('visibilitychange', () => (document.hidden ? stopReading() : startReading()));

// --------------------------------------------------------------------- key

$('connectBox').onclick = async () => {
  update({ keyNote: { text: 'Waiting for you to pick a device in the list…', tone: '' } });
  const { device, problem } = await choose(KeyBox);
  if (problem) return update({ keyNote: { text: problem, tone: 'bad' } });
  const started = Date.now();
  device.onStep = (step) => update({ keyNote: { text: `${step}…`, tone: '' } });
  try {
    await device.connect();
    device.onStep = () => {};
    log(`box ready after ${Date.now() - started} ms`);
    update({ box: device, keyNote: { text: 'Key box connected.', tone: 'good' } });
  } catch (e) {
    update({ keyNote: { text: e.message, tone: 'bad' } });
  }
};

let confirmTimer;
let confirmSince = 0;
function endConfirm() {
  clearTimeout(confirmTimer);
  state.confirming = null;
}

for (const button of keyButtons) {
  button.onclick = () => {
    if (state.pressing) return;
    if ('confirm' in button.dataset && state.confirming !== button) {
      endConfirm();
      confirmSince = Date.now();
      confirmTimer = setTimeout(() => update({ confirming: null, keyNote: { text: '', tone: '' } }), 4000);
      const text = button.dataset.command === 'HoldLock'
        ? 'Presses the key’s lock button for 5 seconds. Some Geely models start remotely this way.' : '';
      return update({ confirming: button, keyNote: { text, tone: '' } });
    }
    // An accidental double tap is not a confirmation.
    if (state.confirming && Date.now() - confirmSince < 400) return;
    endConfirm();
    press(button);
  };
}

async function press(button) {
  update({ pressing: button, keyNote: { text: '', tone: '' } });
  let keyNote;
  if (state.demo) {
    await sleep(1000);
    keyNote = { text: 'Demo only. Nothing was sent.', tone: '' };
  } else {
    const { kind, reason } = await state.box.press(Command[button.dataset.command], state.key);
    keyNote = kind === 'pressed' ? { text: 'Key button pressed. Check that the car’s lights flashed.', tone: 'good' }
      : kind === 'unknown' ? { text: 'Sent, but not confirmed. Check whether the car is locked.', tone: 'bad' }
      : { text: reason, tone: 'bad' };
  }
  update({ pressing: null, keyNote });
}

// ------------------------------------------------------------------- setup

const CODE_HELP = '32 letters and digits. Dashes are optional.';

function codeProblem(text) {
  $('code').setAttribute('aria-invalid', String(Boolean(text)));
  $('codeHelp').textContent = text || CODE_HELP;
}
codeProblem('');

$('openSetup').onclick = () => { endConfirm(); update({ setup: true }); scrollTo(0, 0); };
$('closeSetup').onclick = () => { update({ setup: false }); scrollTo(0, 0); };
$('code').oninput = () => codeProblem('');
$('code').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('pairForm').requestSubmit(); } };

$('pairForm').onsubmit = async (e) => {
  e.preventDefault();
  const bytes = parsePairingCode($('code').value);
  if (!bytes) return codeProblem('The code has 32 letters and digits, using only 0-9 and A-F.');
  try {
    const key = await importKey(bytes);
    await saveKey(key);
    $('code').value = '';
    $('code').blur();
    update({ key, keyNote: { text: '', tone: '' } });
  } catch {
    codeProblem('This browser could not store the code. Turn off private browsing and try again.');
  }
};

$('forget').onclick = async () => {
  await forgetKey();
  state.box?.disconnect();
  update({ key: null, box: null, keyNote: { text: '', tone: '' } });
};

$('demo').onchange = (e) => {
  localStorage.setItem('demo', e.target.checked ? 'yes' : 'no');
  update({ demo: e.target.checked, keyNote: { text: '', tone: '' } });
  startReading();
};

$('copyLog').onclick = async () => {
  const text = logLines.join('\n') || 'Nothing has happened yet.';
  $('log').value = text;
  $('log').hidden = false; // still selectable by hand if copying is not allowed
  try {
    await navigator.clipboard.writeText(text);
    $('copyLog').textContent = 'Copied';
    setTimeout(() => { $('copyLog').textContent = 'Copy log'; }, 2000);
  } catch { $('log').select(); }
};

// ------------------------------------------------------------------- start

try { state.key = await loadKey(); } catch { /* storage blocked: Setup explains when pairing */ }
log(navigator.userAgent.replace(/^Mozilla\/5\.0 /, ''));
render();
startReading();
