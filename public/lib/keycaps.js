// Shortcuts are written once, Electron style ("CmdOrCtrl+Shift+K"), then shown with the right keycaps and matched per OS.

export const DEFAULT_SHORTCUTS = {
  mute: 'CmdOrCtrl+Shift+M',
  clip: 'CmdOrCtrl+Shift+K',
  record: 'CmdOrCtrl+Shift+R'
};

export function platformFrom(value = '') {
  if (/mac|darwin|iphone|ipad/i.test(value)) return 'darwin';
  if (/^win/i.test(value)) return 'win32';
  return 'linux';
}

const MAC = { ctrl: '⌃', alt: '⌥', shift: '⇧', mod: '⌘' };
const PC = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', mod: 'Ctrl', super: 'Super' };
const MAC_ORDER = ['ctrl', 'alt', 'shift', 'mod'];
const PC_ORDER = ['mod', 'ctrl', 'super', 'alt', 'shift'];

export function parseShortcut(accelerator) {
  const mods = new Set();
  let key = '';
  for (const part of String(accelerator || '').split('+').map((p) => p.trim()).filter(Boolean)) {
    if (/^(cmdorctrl|commandorcontrol)$/i.test(part)) mods.add('mod');
    else if (/^(cmd|command|super|meta)$/i.test(part)) mods.add('super');
    else if (/^(ctrl|control)$/i.test(part)) mods.add('ctrl');
    else if (/^(alt|option)$/i.test(part)) mods.add('alt');
    else if (/^shift$/i.test(part)) mods.add('shift');
    else key = part.length === 1 ? part.toUpperCase() : part;
  }
  return { mods, key };
}

export function keycaps(accelerator, platform = 'linux') {
  const { mods, key } = parseShortcut(accelerator);
  if (platform === 'darwin') {
    if (mods.has('super')) mods.add('mod');
    return [...MAC_ORDER.filter((m) => mods.has(m)).map((m) => MAC[m]), key].filter(Boolean);
  }
  if (mods.has('mod')) mods.delete('ctrl');
  return [...PC_ORDER.filter((m) => mods.has(m)).map((m) => PC[m]), key].filter(Boolean);
}

export function shortcutLabel(accelerator, platform = 'linux') {
  return keycaps(accelerator, platform).join(platform === 'darwin' ? '' : '+');
}

/** Does a keydown event match? `code` is used so that Alt and Shift layouts don't change the letter. */
export function matchesShortcut(event, accelerator, platform = 'linux') {
  const { mods, key } = parseShortcut(accelerator);
  if (!key) return false;
  const mac = platform === 'darwin';
  const wantCtrl = mods.has('ctrl') || (!mac && mods.has('mod'));
  const wantMeta = mods.has('super') || (mac && mods.has('mod'));
  if (event.ctrlKey !== wantCtrl || event.metaKey !== wantMeta) return false;
  if (event.altKey !== mods.has('alt') || event.shiftKey !== mods.has('shift')) return false;
  if (event.code === `Key${key}` || event.code === `Digit${key}`) return true;
  return String(event.key || '').toUpperCase() === key.toUpperCase();
}

/** Builds an accelerator from a keydown, for the "press a shortcut" fields. Null until a real key with a modifier is down. */
export function shortcutFromEvent(event, platform = 'linux') {
  if (/^(Control|Shift|Alt|Meta|AltGraph)$/.test(event.key)) return null;
  const mac = platform === 'darwin';
  const parts = [];
  if (mac ? event.metaKey : event.ctrlKey) parts.push('CmdOrCtrl');
  if (mac && event.ctrlKey) parts.push('Ctrl');
  if (!mac && event.metaKey) parts.push('Super');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  const isFn = /^F\d{1,2}$/.test(event.key);
  const code = /^(Key|Digit)(.)$/.exec(event.code || '');
  const key = isFn ? event.key : code ? code[2] : '';
  if (!key || (!isFn && !parts.some((p) => p !== 'Shift'))) return null;
  return [...parts, key].join('+');
}
