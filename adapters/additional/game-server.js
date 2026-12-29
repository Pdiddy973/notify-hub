// Game server adapter: start, stop, crash, update, and backup events from a dedicated game server.
// Copy it into the hub's adapters folder to use it. A script on the server posts one JSON body per event:
//   { game, server, host, event, message?, version?, world?, details?: { name: value } }
// event is one of EVENTS below; an unknown event is posted as info with its message.

const LIMIT = { title: 256, body: 4000, fieldName: 256, fieldValue: 1024, fields: 25 };

// severity, title after the game's name, and the state key the event belongs to.
// Server events have no key: the hub tracks a key by severity alone, and several of them share one.
const EVENTS = {
  started: ['success', 'is online', null],
  stopped: ['info', 'stopped', null],
  restarting: ['info', 'is restarting', null],
  crashed: ['error', 'crashed', null],
  'start-failed': ['error', 'did not finish starting', null],
  update: ['success', 'updated', null],
  'update-failed': ['warning', 'update failed', null],
  backup: ['success', 'backed up', 'backup'],
  'backup-failed': ['error', 'backup failed', 'backup'],
  'mods-updated': ['info', 'mods updated', null],
};

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value) =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : '';
const cut = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function fields(body) {
  const list = [];
  const add = (name, value, inline = true) => {
    const shown = text(value).trim();
    if (shown && list.length < LIMIT.fields) {
      list.push({ name: cut(name, LIMIT.fieldName), value: cut(shown, LIMIT.fieldValue), inline });
    }
  };
  add('Server', body.server);
  add('Version', body.version);
  add('World', body.world);
  if (isObject(body.details)) {
    for (const [name, value] of Object.entries(body.details)) add(name, value);
  }
  return list;
}

export default {
  id: 'game-server',
  name: 'Game server',
  version: 1,
  parse: 'json',
  // Repeated successful backups are posted once
  onlyChanges: true,
  config: {
    game: { type: 'string', label: 'Game name, used when the hook sends none', default: '' },
  },
  // Set each game's own icon on its source page
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/valheim.png' },
  normalize({ body, config }) {
    if (!isObject(body)) throw new Error('The body must be a JSON object');
    const event = text(body.event).trim().toLowerCase();
    if (!event) throw new Error('event is missing');
    const game = text(body.game).trim() || text(config.game).trim() || 'Game server';
    const host = text(body.host).trim();
    const server = text(body.server).trim();
    const [severity, what, keyName] = EVENTS[event] ?? ['info', event.replace(/-/g, ' '), null];
    const message = text(body.message).trim();
    return [
      {
        event,
        severity,
        title: cut(`${game} ${what}`, LIMIT.title),
        ...(message ? { body: cut(message, LIMIT.body) } : {}),
        fields: fields(body),
        ...(keyName ? { key: [host, game, server, keyName].join('|') } : {}),
      },
    ];
  },
  help:
    'POST JSON from the game server to this URL: game, server, host, event, and optionally message, version, ' +
    'world, and details (name: value). Events: started, stopped, restarting, crashed, start-failed, update, ' +
    'update-failed, backup, backup-failed, and mods-updated. Turn on "Only post when the status changes" to ' +
    'post a regular backup only when it starts or stops failing.',
  events: {
    started: 'The server finished loading and players can join',
    stopped: 'The server was stopped',
    restarting: 'The nightly restart began: backup, update, start',
    crashed: 'The server stopped on its own',
    'start-failed': 'The server did not finish loading in time',
    update: 'A game update was installed',
    'update-failed': 'The game update did not finish',
    backup: 'A world backup was saved',
    'backup-failed': 'A world backup failed',
    'mods-updated': 'The server mods were installed or updated',
  },
  samples: [
    {
      name: 'started',
      body: {
        game: 'Valheim',
        server: 'My server',
        host: 'game-1',
        event: 'started',
        message: 'Back online after the nightly restart.',
        version: '0.220.5',
        world: 'Midgard',
        details: { 'Start-up': '1 min 42 s', Mods: '12' },
      },
    },
    {
      name: 'update',
      body: {
        game: 'Valheim',
        server: 'My server',
        host: 'game-1',
        event: 'update',
        message: 'SteamCMD installed a new build.',
        details: { Build: '20512345 → 20598765' },
      },
    },
    {
      name: 'backup failed',
      body: {
        game: 'Valheim',
        host: 'game-1',
        event: 'backup-failed',
        message: 'tar: /mnt/backups: Permission denied',
      },
    },
    {
      name: 'crashed',
      body: {
        game: 'Valheim',
        server: 'My server',
        host: 'game-1',
        event: 'crashed',
        message: 'The server process ended with exit code 139. systemd starts it again in 30 s.',
      },
    },
  ],
};
