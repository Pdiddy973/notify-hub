import type { AdapterDefinition } from '../definition.js';
import { fields, obj, optional, text, type ArrMessage } from './_arr.js';

type Section = 'new' | 'cleared' | 'current';

function sectionOf(line: string): Section | undefined {
  if (/^new alerts?:$/i.test(line)) return 'new';
  if (/^(the following|these) alerts? ha(s|ve) been cleared:$/i.test(line)) return 'cleared';
  if (/^current alerts?:$/i.test(line)) return 'current';
  return undefined;
}

// The alerts under each heading. A bullet indented deeper than the first one of its section
// belongs to the alert above it, and any other line continues that alert.
function readAlerts(lines: string[]): Record<Section, string[]> {
  const alerts: Record<Section, string[]> = { new: [], cleared: [], current: [] };
  let section: Section | undefined;
  let indent = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const next = sectionOf(line);
    if (next) {
      section = next;
      continue;
    }
    if (!section || !line) continue;
    const list = alerts[section];
    const depth = raw.length - raw.trimStart().length;
    const isBullet = line.startsWith('* ');
    if (isBullet && list.length === 0) indent = depth;
    if (isBullet && depth <= indent) list.push(line.slice(2).trim());
    else if (list.length)
      list.push(`${list.pop()}${isBullet ? `\n  - ${line.slice(2).trim()}` : ` ${line}`}`);
  }
  return alerts;
}

type Level = 'success' | 'info' | 'warning' | 'error';

// Each category is an event, and `<category>-cleared` the event for its alerts that are over.
const CATEGORIES = {
  pool: 'Pools, scrubs, pool space, datasets, and quotas',
  disk: 'Disks: SMART, temperature, and wear',
  hardware: 'Memory, sensors, power supplies, enclosures, and other hardware',
  ups: 'UPS power and battery',
  replication: 'Replication tasks',
  snapshot: 'Snapshot tasks and snapshot counts',
  rsync: 'Rsync tasks',
  'cloud-task': 'Cloud sync and cloud backup tasks',
  certificate: 'Certificates',
  app: 'Apps, Docker, and catalogs',
  network: 'Network links and time',
  security: 'Logins, accounts, API keys, audit, and encryption keys',
  sharing: 'SMB, NFS, iSCSI, and other shares',
  ha: 'High availability: controllers and failover',
  system: 'System services, TrueCommand, and TrueNAS Connect',
  update: 'System, app, and pool feature updates',
  alert: 'Alerts the hub does not know',
} as const;
type Category = keyof typeof CATEGORIES;

// The start of each TrueNAS alert text, with `*` for a value TrueNAS fills in, as of TrueNAS 25.10
// and its development branch. Levels follow TrueNAS: its critical, error, and alert levels are
// errors, its warning and notice levels warnings; disk and memory errors are raised to errors.
const TEXTS: [Category, Level, string[]][] = [
  ['pool', 'error', ['Pool * state is ', 'Boot pool status is ']],
  ['pool', 'error', ['Pool *: special allocation class usage exceeds *. Tier rewrites']],
  ['pool', 'error', ['Tier migration job * encountered an error']],
  [
    'pool',
    'warning',
    [
      'Pool *: special allocation class usage exceeds ',
      'Scrub for pool * is paused',
      '* is consuming USB devices',
      '* exceeded on dataset ',
      'The following datasets are not encrypted',
      '* task "*" will not be executed because it uses a locked dataset',
    ],
  ],
  ['pool', 'success', ['Tier migration job * completed successfully']],
  ['pool', 'info', ['Scrub of pool * has started']],
  [
    'disk',
    'error',
    [
      '* uncorrectable errors reported for ',
      '* (*) failed a SMART selftest',
      '* (*) is reporting a low spare block reserve',
      'Disk * (with serial: *) critical temperature threshold',
      'Disk(s): * are formatted with Data Integrity Feature',
      'A USB storage device * has been connected',
    ],
  ],
  ['disk', 'warning', ['* (*) has a high erase cycle count', '*% of lifetime left on SATA DOM']],
  [
    'hardware',
    'error',
    [
      '* total uncorrected errors detected for ',
      'Enclosure (*): Element ',
      'JBOF: "*" (*) * is critical',
      'JBOF: "*" (*) does not provide valid data',
      'JBOF: "*" (*) Failed to communicate',
      'NVDIMM: "*" is running invalid firmware',
      'NVDIMM: "*" is running firmware version',
      'A critical IPMI firmware update is available',
      'Sensor * is * value: ',
      '* is * showing: ',
      'Fibre Channel HBAs replaced',
    ],
  ],
  [
    'hardware',
    'warning',
    [
      '* correctable memory errors occurred',
      'This system is running an old BIOS version',
      'DMI Type 1 Version is ',
      'IPMI System Event Log low space left',
      "Sensor: '*' had an ",
      'NVDIMM: "*" is reporting ',
      'NVDIMM Energy Source Remaining Lifetime',
      'NVDIMM Memory Module Remaining Lifetime',
      'JBOF: "*" (*) * is noncritical',
      'JBOF: "*" (*) reports UUID',
      'Incomplete removal of JBOF',
      'One or more GPUs previously configured for isolation',
      'Fibre Channel HBAs added',
    ],
  ],
  ['hardware', 'success', ['Enclosure (*) is healthy']],
  [
    'ups',
    'error',
    [
      'UPS * battery level low',
      'UPS * is on battery power',
      'UPS * Battery needs replacement',
      'Communication with UPS * lost',
    ],
  ],
  ['ups', 'success', ['UPS * is on line power', 'Communication with UPS * established']],
  ['replication', 'error', ['Replication "*" failed']],
  ['replication', 'success', ['Replication "*" succeeded']],
  ['snapshot', 'error', ['Snapshot Task For Dataset "*" failed']],
  [
    'snapshot',
    'warning',
    [
      'Your system has more snapshots',
      'SMB share * has more snapshots',
      'VMWare login to * failed',
      'Creating VMWare snapshot ',
      'Deletion of VMWare snapshot ',
    ],
  ],
  ['rsync', 'error', ['Rsync "*" task for "*" failed']],
  ['rsync', 'success', ['Rsync "*" task for "*" succeeded']],
  ['cloud-task', 'error', ['Cloud backup task "*" failed', 'Cloud sync task "*" failed']],
  ['cloud-task', 'info', ['* is no longer a supported Cloud Credential']],
  ['certificate', 'error', ['Certificate * has expired', 'Web UI HTTPS certificate setup failed']],
  ['certificate', 'warning', ['Certificate * is expiring within ', 'Failed to parse ']],
  [
    'app',
    'error',
    [
      'Failed to configure docker for Applications',
      'Failed to start docker for Applications',
      'App(s) failed to migrate',
      'Failed to sync * catalog',
    ],
  ],
  ['app', 'warning', ['* Applications in * Catalog are not healthy']],
  [
    'network',
    'error',
    [
      'These ports are not ACTIVE on BOND interface',
      'BOND Interface * references missing ports',
      'There are no ACTIVE ports on BOND interface',
    ],
  ],
  ['network', 'warning', ['NTP health check failed']],
  [
    'security',
    'error',
    [
      'All administrator accounts with full administrator privilege are expired',
      'FIPS is *, but FIPS provider is ',
      'Root File System Verification reported',
      'Failed to perform audit query',
      'Audit service failed backend setup',
      'The * audit database contains ',
      'Failed to connect to * KMIP Server',
      'Failed to sync * with KMIP Server',
    ],
  ],
  [
    'security',
    'warning',
    [
      '* SSH login failures in the last 24 hours',
      '* API login failures in the last 24 hours',
      'The root or default system administrator account was used',
      'The deprecated REST API was used',
      'Root user has their password disabled',
      '*: API key has been revoked',
      'The following local user accounts ',
      'NSS query results are different',
      'Privilege * grants ',
      'The following clients have attempted NTLMv1 authentication',
    ],
  ],
  [
    'sharing',
    'error',
    [
      'iSCSI access to target * is disabled',
      'SMB shares have path-related configuration issues',
      '/etc/exports.d contains entries',
      'NFS shares have invalid names',
    ],
  ],
  [
    'sharing',
    'warning',
    [
      '* share "*" is unavailable because it uses a locked dataset',
      'S3 bucket "*" is unavailable',
      'This path is used by multiple services or workloads',
      'Share search does not work because TrueSearch cannot run',
      'Webshare was stopped',
      'The following clients have established SMB1 sessions',
      'One or more SMB users do not have a valid SMB password hash',
      'SMB shares disabled due to invalid group',
      'SMB shares cannot use Veeam Fast Clone',
      'These directories in private datasets SMB shares are not datasets',
      'NFS services could not bind to specific IP addresses',
      'The NFS share, *, has * entries',
      'NFS shares refer to the following unresolvable hosts',
      'The iSCSI Authorized Access with Group ID ',
      'These IP addresses are bound to an iSCSI Portal but not found',
      'Prior to upgrade ',
      'Multiple mutual CHAP peers defined for discovery auth',
    ],
  ],
  [
    'ha',
    'error',
    [
      'Disks with serial * present on ',
      'Network interfaces * present on ',
      'Failover failed',
      'Failover internal interface not found',
      'Other TrueNAS controller is inaccessible',
      'Failed to check failover status',
      'At least 1 network interface is required to be marked critical',
      'The automatic synchronization of ',
      'Tried for * minutes to sync configuration information',
      'TrueNAS software versions must match',
      'Controllers VRRP states do not agree',
    ],
  ],
  ['ha', 'warning', ['* had a failover event', 'Memory size on this controller']],
  [
    'system',
    'error',
    [
      'Failed to check for alert ',
      'TrueNAS Connect no longer recognizes this system',
      'TrueNAS Connect has been disabled',
      'Failed to connect to TrueNAS Connect Heartbeat Service',
      'TrueCommand API Key has been disabled',
      'TrueCommand service failed scheduled health check',
      'TrueCommand container failed scheduled health check',
      'System mocking endpoints used',
    ],
  ],
  [
    'system',
    'warning',
    [
      'The following active service is deprecated',
      'The following service configuration is deprecated',
      'Currently running system version profile',
      'Core files for executables have been found',
      'System is not ready for Kdump',
      'The configured timezone * is not available',
      'The syslog-ng service is not running',
      'Your Gmail OAuth configuration was discarded',
      'Creating an automatic alert for ',
    ],
  ],
  ['system', 'info', ['Confirmation is pending for TrueCommand API Key']],
  [
    'update',
    'info',
    [
      'A system update is available',
      'Updates are available for * application',
      'New ZFS version or feature flags are available for pool',
    ],
  ],
];

const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KNOWN = TEXTS.flatMap(([category, level, starts]) =>
  starts.map((start) => ({
    category,
    level,
    pattern: new RegExp(`^${start.split('*').map(escape).join('.*?')}`, 's'),
  })),
);

// On an HA system each alert starts with its controller, such as "Active Controller (A) - ".
const CONTROLLER = /^(\w+ )?Controller \(?[AB]\)? - /;

const ROUTINE = /^Scrub of pool .* has finished\b(?!.*\berrors?\b)/is;
const SERIOUS =
  /\b(errors?|fail(s|ed|ing|ures?)?|degraded|fault(s|ed)?|offline|unavail(able)?|suspended|removed|unreadable|uncorrectable|unhealthy|not healthy|corrupt(ed|ion)?|critical)\b/i;

interface Alert {
  text: string;
  category: Category;
  level: Level;
}

// The text carries no alert level or kind. A known text gets its TrueNAS level and category, pool
// space its level by TrueNAS's thresholds, and any other text is judged by its words.
function classify(text: string): Alert {
  const own = text.replace(CONTROLLER, '').replace(/\s+/g, ' ');
  const space = /^Space usage for pool '.*' is (\d+)%/.exec(own);
  if (space) return { text, category: 'pool', level: Number(space[1]) >= 95 ? 'error' : 'warning' };
  const known = KNOWN.find(({ pattern }) => pattern.test(own));
  if (known) return { text, category: known.category, level: known.level };
  const words = own.replace(/\b(0|no) errors\b/gi, '');
  const level = ROUTINE.test(words) ? 'info' : SERIOUS.test(words) ? 'error' : 'warning';
  const category = /\b(pool|scrub|dataset)\b/i.test(own)
    ? 'pool'
    : /\/dev\/|\b(disks?|SMART|sectors?)\b/i.test(own)
      ? 'disk'
      : /\bcertificate\b/i.test(own)
        ? 'certificate'
        : 'alert';
  return { text, category, level };
}

// Discord cuts titles at 256 characters, so a longer alert is given in full in the body.
const MAX_HEADLINE = 180;
function headline(alert: string): string {
  const first = alert.split('\n')[0]!;
  return first.length > MAX_HEADLINE ? `${first.slice(0, MAX_HEADLINE)}…` : first;
}

function message(host: string, alert: Alert, cleared: boolean, active: ArrMessage['fields']): ArrMessage {
  const title = headline(alert.text);
  return {
    event: cleared ? `${alert.category}-cleared` : alert.category,
    // An alert that is over is good news, unless it was routine.
    severity: !cleared
      ? alert.level
      : alert.level === 'warning' || alert.level === 'error'
        ? 'success'
        : 'debug',
    title: cleared ? `${host}, cleared: ${title}` : `${host}: ${title}`,
    ...optional('body', title === alert.text ? '' : alert.text),
    fields: active,
  };
}

// An alert's text without the values that change while it lasts: a count at its start, percentages,
// temperatures, days left, counts in parentheses, and used space. Every other number stays, since it
// can be part of a name or a serial number.
const shape = (text: string) =>
  text
    .replace(/^((?:\w+ )?Controller \(?[AB]\)? - )?\d+(?=%? )/, '$1#')
    .replace(/(?<= )\d+(\.\d+)?%/g, '#%')
    .replace(/\b(current temp is|expiring within) \d+/g, '$1 #')
    .replace(/\b(count|raw|reserve|snapshots) \(\d+/g, '$1 (#')
    .replace(/(?<=% )\([^()]* of [^()]*\)/g, '(#)');

// One message for each alert, new ones first. TrueNAS replaces an alert whose values change, such
// as a growing error count, by clearing the old one and adding the new one: only the new one is posted.
function normalize(raw: string): ArrMessage[] {
  const lines = raw.split(/\r?\n/);
  const named = /^TrueNAS @ (.+)$/.exec(lines[0]!.trim())?.[1];
  const host = named ?? 'TrueNAS';
  const sections = readAlerts(lines);
  const active = fields(['Active alerts', String(sections.current.length)]);
  const added = sections.new.map(classify);
  const replaced = new Set(sections.new.map(shape));
  const cleared = sections.cleared.filter((alert) => !replaced.has(shape(alert))).map(classify);

  if (added.length || cleared.length) {
    return [
      ...added.map((alert) => message(host, alert, false, active)),
      ...cleared.map((alert) => message(host, alert, true, active)),
    ];
  }
  const rest = lines
    .slice(named ? 1 : 0)
    .map((line) => line.trim())
    .join('\n')
    .trim();
  if (rest === 'This is a test alert')
    return [{ event: 'test', severity: 'debug', title: `${host}: test alert` }];
  return [
    { event: 'message', severity: 'warning', title: `Message from ${host}`, ...optional('body', rest) },
  ];
}

const slack = (lines: string[]) => ({ text: `TrueNAS @ nas  \n  \n${lines.join('\n')}\n` });

// Reads the text TrueNAS sends to its Slack alert service.
export default {
  id: 'truenas',
  name: 'TrueNAS',
  version: 3,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/truenas.png' },
  normalize({ body }) {
    const message = text(obj(body).text).trim();
    if (!message) throw new Error('A TrueNAS alert needs text');
    return normalize(message);
  },
  help:
    'In TrueNAS, open the alert settings, add an alert service of type Slack, and paste the webhook URL ' +
    'from this page. Then send a test alert. Each alert becomes its own message. TrueNAS sends no alert ' +
    'level or kind, so the hub recognizes the text of each TrueNAS alert: its event is the category, ' +
    'such as pool, disk, ups, or update, and an alert that is over is the category with -cleared, such ' +
    "as pool-cleared. The severity is TrueNAS's own level: critical alerts are errors, notices are " +
    'warnings, and finished tasks are successes; Formatting can change it for each event. A text the ' +
    'hub does not know is judged by its words, and its event is alert unless it names a pool, disk, or ' +
    'certificate. Other events: test and message.',
  events: {
    ...CATEGORIES,
    ...Object.fromEntries(
      Object.entries(CATEGORIES).map(([category, description]) => [
        `${category}-cleared`,
        `Over: ${description}`,
      ]),
    ),
    message: 'Any other message',
    test: 'Test message',
  },
  samples: [
    {
      name: 'pool',
      body: slack([
        'New alert:',
        '',
        '  * Pool tank state is DEGRADED: One or more devices are faulted.',
        '',
        'Current alerts:',
        '',
        '  * Pool tank state is DEGRADED: One or more devices are faulted.',
      ]),
    },
    {
      name: 'every category',
      body: slack([
        'New alerts:',
        '',
        "  * Space usage for pool 'tank' is 91%.",
        '  * 2 uncorrectable errors reported for sda (SERIAL1).',
        '  * 1 correctable memory errors occurred in the last 24 hours.',
        '  * UPS ups is on battery power.',
        '  * Replication "nightly" succeeded.',
        '  * Snapshot Task For Dataset "tank/media" failed: dataset is busy.',
        '  * Rsync "PUSH" task for "/mnt/tank/media" failed.',
        '  * Cloud sync task "offsite" failed.',
        "  * Certificate 'web' is expiring within 5 days.",
        '  * Failed to start docker for Applications: no space left on device',
        '  * There are no ACTIVE ports on BOND interface bond0. Please check cabling and switch.',
        '  * 3 SSH login failures in the last 24 hours',
        '  * SMB shares cannot use Veeam Fast Clone due to incorrect ZFS recordsize: media',
        '  * Failover failed. Check /var/log/failover.log on both controllers.',
        '  * The syslog-ng service is not running. The system does not record log messages or audit events.',
        '  * Updates are available for 1 application: scrutiny',
        '  * Something new happened',
        '',
        'These alerts have been cleared:',
        '',
        '  * Pool tank state is DEGRADED: One or more devices are faulted.',
        '  * Disk sdb (with serial: SERIAL2) critical temperature threshold is 60 degrees celsius and the current temp is 61 degrees celsius',
        '  * Sensor PSU1 is above upper critical value: 13.1 V',
        '  * UPS ups is on line power.',
        '  * Replication "nightly" failed: connection refused.',
        '  * Your system has more snapshots (10001) than recommended (10000). Performance or functionality might degrade.',
        '  * Rsync "PULL" task for "/mnt/tank/backup" succeeded.',
        '  * Cloud backup task "offsite" failed.',
        "  * Certificate 'web' has expired.",
        '  * 1 Applications in TRUENAS Catalog are not healthy.',
        '  * NTP health check failed - No Active NTP peers',
        '  * The following local user accounts have expired: guest',
        '  * NFS shares have invalid names: media',
        '  * Other TrueNAS controller is inaccessible. Contact support. Incident ID: 1.',
        '  * Core files for executables have been found in /var/db/system/cores/.',
        '  * A system update is available. Go to System → Update to download and apply the update.',
        '  * Something old happened',
        '',
        'Current alerts:',
        '',
        "  * Space usage for pool 'tank' is 91%.",
      ]),
    },
  ],
} satisfies AdapterDefinition;
