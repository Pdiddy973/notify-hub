// Arcane adapter: image updates, container updates and crashes, deployments, and host alerts from Arcane 3.
// Copy it into the hub's adapters folder to use it. Arcane's Generic Webhook posts the body in TEMPLATE;
// its message is plain text with a "Label: value" line per detail, which the adapter reads back.

const TEMPLATE = `{
  "event": "{{.event}}",
  "environment": "{{.environment}}",
  "title": "{{.title}}",
  "message": "{{.message}}"
}`;

const LIMIT = { title: 256, body: 4000, fieldValue: 1024 };

const LABELS = new Set([
  'Agent',
  'Branch',
  'Commit',
  'Container',
  'Current',
  'Current Version',
  'Elapsed',
  'Failure',
  'Fixable Vulnerabilities',
  'Image',
  'Latest',
  'Link',
  'Message',
  'Metric',
  'Overview',
  'Previous Version',
  'Project',
  'Repository',
  'Sample CVEs',
  'Severity Breakdown',
  'Source',
  'Status',
  'Summary',
  'Total Space Reclaimed',
  'Update Type',
  'Value',
]);
// An error or a commit message can run over several lines, which may look like labels themselves. It ends
// only at a label that Arcane writes after it.
const MULTILINE = {
  Failure: new Set(['Repository', 'Branch', 'Commit', 'Changed service']),
  Message: new Set(['Link', 'Changed service']),
};

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const cut = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const code = (value) => `\`${value.replace(/`/g, "'")}\``;
const isHttpUrl = (value) => /^https?:\/\/\S+$/i.test(value);

// Splits a message into its labels, its bulleted blocks (one per image or container), its dashed items,
// and the lines under a prune report's Errors.
function read(message, type) {
  const labels = {};
  const changed = [];
  const blocks = [];
  const items = {};
  const errors = [];
  let heading = '';
  let open = '';
  let inErrors = false;
  for (const line of message.split(/\r?\n/)) {
    if (inErrors) {
      if (line.trim()) errors.push(line.replace(/^- /, '').trim());
      continue;
    }
    const [, mark, name, value] = /^(• |- )?([^:]+):(?: (.*))?$/.exec(line) ?? [];
    if (open && (mark || !MULTILINE[open].has(name))) {
      labels[open] += `\n${line}`;
    } else if (mark === '• ') {
      if (heading) blocks.push({ name: heading });
      heading = '';
      if (blocks.length) blocks.at(-1)[name] = text(value);
    } else if (line === 'Errors:' && type === 'prune_report') {
      inErrors = true;
    } else if (name === 'Changed service' && !mark) {
      changed.push(text(value));
      open = '';
    } else if (!mark && LABELS.has(name) && !Object.hasOwn(labels, name)) {
      labels[name] = text(value);
      open = Object.hasOwn(MULTILINE, name) ? name : '';
    } else if (mark) {
      items[name] = text(value);
    } else if (line.trim()) {
      heading = line.trim();
    }
  }
  return { labels, changed, blocks, items, errors };
}

function fields(...entries) {
  return entries
    .map(([name, value, inline = true]) => ({ name, value: cut(text(value), LIMIT.fieldValue), inline }))
    .filter((field) => field.value);
}

// Whole lines that fit in a message, and how many were left out.
function lines(all) {
  const kept = [];
  let used = 0;
  for (const line of all) {
    if (used + line.length + 1 > LIMIT.body - 30) break;
    kept.push(line);
    used += line.length + 1;
  }
  const hidden = all.length - kept.length;
  return [...kept, ...(hidden ? [`… and ${hidden} more`] : [])].join('\n');
}

// "`old` → `new`", or the one that is known.
const change = (from, to) =>
  [from, to]
    .filter(Boolean)
    .map((version) => code(version))
    .join(' → ');

const commit = (value) => text(value).replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1');

function imageUpdate({ labels, blocks }, on) {
  // Arcane's simple test is an update of this image.
  if (labels.Image === 'test/image:latest') {
    return {
      event: 'test',
      severity: 'debug',
      title: 'Arcane test',
      body: 'Test message from the Generic Webhook provider.',
    };
  }
  if (labels.Image) {
    const found = labels.Status !== 'No Update';
    return {
      severity: 'info',
      title: `${found ? 'Image update' : 'No image update'}${on}: ${labels.Image}`,
      body: change(labels.Current, labels.Latest),
    };
  }
  if (!blocks.length) return undefined;
  return {
    severity: 'info',
    title: `${plural(blocks.length, 'image update')} available${on}`,
    body: lines(
      blocks.map((block) => {
        const notes = isHttpUrl(text(block['Release notes'])) ? `[notes](<${block['Release notes']}>)` : '';
        return [`**${block.name}**`, change(block.Current, block.Latest), notes].filter(Boolean).join(' · ');
      }),
    ),
  };
}

function containerUpdate({ labels, blocks }, on) {
  if (labels.Container) {
    return {
      severity: 'success',
      title: `Updated ${labels.Container}${on}`,
      body: change(labels['Previous Version'], labels['Current Version']),
      fields: fields(['Image', labels.Image]),
    };
  }
  if (!blocks.length) return undefined;
  return {
    severity: 'success',
    title: `${plural(blocks.length, 'container')} updated${on}`,
    body: lines(
      blocks.map((block) =>
        [`**${block.name}**`, block.Image, change(block['Previous Version'], block['Current Version'])]
          .filter(Boolean)
          .join(' · '),
      ),
    ),
  };
}

const containerProblem = (what) => (parsed, on) =>
  parsed.labels.Container && {
    severity: 'error',
    title: `${parsed.labels.Container} ${what}${on}`,
    body: parsed.labels.Status,
  };

function autoHeal({ labels }, on) {
  return (
    labels.Container && {
      severity: 'warning',
      title: `${labels.Container} was restarted${on}`,
      body: labels.Status,
    }
  );
}

function metricsAlert({ labels }, on, environment) {
  if (!labels.Metric) return undefined;
  const resolved = /^Back below/.test(labels.Status ?? '');
  return {
    severity: resolved ? 'success' : 'warning',
    title: `${labels.Metric} ${resolved ? 'is back to normal' : 'is high'}${on}: ${labels.Value ?? ''}`,
    body: labels.Status,
    key: `metrics|${environment}|${labels.Metric}`,
  };
}

function pruneReport({ labels, items, errors }, on) {
  const total = labels['Total Space Reclaimed'];
  if (!total) return undefined;
  return {
    severity: errors.length ? 'warning' : 'success',
    title: `Prune${on}: ${total} reclaimed${errors.length ? `, ${plural(errors.length, 'error')}` : ''}`,
    body: lines(errors.map((error) => `- ${cut(error, 500)}`)),
    fields: fields(...Object.entries(items).filter(([, size]) => size !== '0 B')),
  };
}

function vulnerabilities({ labels }, on) {
  if (!labels.Overview && !labels['Fixable Vulnerabilities'] && !labels['Severity Breakdown'])
    return undefined;
  return {
    severity: 'warning',
    title: `Vulnerability summary${on}`,
    body: [labels.Overview, labels['Fixable Vulnerabilities']].filter(Boolean).join('\n'),
    fields: fields(
      ['Severity', text(labels['Severity Breakdown']).split(/\s+/).join(' · ').replace(/:/g, ' '), false],
      ['Examples', labels['Sample CVEs'], false],
    ),
  };
}

const deployment = (failed) => (parsed, on) => {
  const { labels, changed } = parsed;
  if (!labels.Project) return undefined;
  return {
    severity: failed ? 'error' : 'success',
    title: `${labels.Project} ${failed ? 'failed to deploy' : 'deployed'}${on}`,
    body: lines([
      ...(labels.Failure ? [cut(labels.Failure.trim(), 1500)] : []),
      ...changed.map((service) => `- ${service}`),
    ]),
    fields: fields(
      ['Source', labels.Source],
      ['Took', labels.Elapsed],
      ['Repository', labels.Repository],
      ['Branch', labels.Branch],
      ['Commit', commit(labels.Commit)],
      ['Message', labels.Message, false],
    ),
    ...(isHttpUrl(labels.Link ?? '') ? { url: labels.Link } : {}),
  };
};

const EVENTS = {
  image_update: imageUpdate,
  container_update: containerUpdate,
  container_died: containerProblem('crashed'),
  container_oom: containerProblem('ran out of memory'),
  container_unhealthy: containerProblem('is unhealthy'),
  auto_heal: autoHeal,
  deployment_successful: deployment(false),
  deployment_failed: deployment(true),
  metrics_alert: metricsAlert,
  prune_report: pruneReport,
  vulnerability_found: vulnerabilities,
};

export default {
  id: 'arcane',
  name: 'Arcane',
  version: 1,
  parse: 'json',
  // Only metrics alerts have a key. Arcane reports those once when they start and once when they end.
  onlyChanges: false,
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/arcane.png' },
  normalize({ body }) {
    const input = isObject(body) ? body : {};
    const type = text(input.event);
    const message = text(input.message);
    if (!type || !message) {
      throw new Error('An Arcane notification needs the payload template shown on the source page');
    }
    const parsed = read(message, type);
    const environment = text(input.environment) || text(parsed.labels.Agent);
    const on = environment ? ` on ${environment}` : '';
    const build = Object.hasOwn(EVENTS, type) ? EVENTS[type] : undefined;
    // An unknown event, or a message Arcane words differently, is posted as it came.
    const result = build?.(parsed, on, environment) || {
      severity: /failed|died|oom|unhealthy/.test(type) ? 'error' : 'info',
      title: text(input.title) || `Arcane: ${type.replace(/_/g, ' ')}`,
      body: message,
    };
    const { body: details, ...rest } = result;
    return [
      {
        event: type.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        ...rest,
        title: cut(result.title, LIMIT.title),
        ...(details ? { body: cut(details, LIMIT.body) } : {}),
      },
    ];
  },
  help:
    'In Arcane, open the notification settings and turn on Generic Webhook. Paste the webhook URL from this ' +
    'page and the payload template below, leave the title key, message key, and content type empty, and choose ' +
    'the events. Save, then send a test. Set it up on the main Arcane only: agents send their events through ' +
    'it, and each message names the environment. Deployment events are off in Arcane until you choose them.',
  snippets: [{ label: 'Payload template', text: TEMPLATE }],
  events: {
    'image-update': 'New image versions are available',
    'container-update': 'Arcane updated one or more containers',
    'container-died': 'A container exited with an error',
    'container-oom': 'A container was killed at its memory limit',
    'container-unhealthy': "A container's health check started failing",
    'auto-heal': 'Arcane restarted an unhealthy container',
    'deployment-successful': 'A project was deployed',
    'deployment-failed': 'A project failed to deploy',
    'metrics-alert': 'CPU, memory, disk, or temperature passed its threshold, or recovered',
    'prune-report': 'A scheduled prune finished',
    'vulnerability-found': 'The daily vulnerability summary',
    test: 'Test message',
  },
  samples: [
    {
      name: 'image updates',
      body: {
        event: 'image_update',
        environment: 'docker-1',
        title: 'Container Image Updates Available',
        message:
          'Container Image Updates Available\n\n2 container image(s) have updates available.\nAgent: docker-1\n\n' +
          'nginx:1.27\n• Type: tag\n• Current: 1.27\n• Latest: 1.28\n' +
          '• Release notes: https://github.com/nginx/nginx/releases\n\n' +
          'redis:7.2-alpine\n• Type: digest\n• Current: sha256:123456...\n• Latest: sha256:456789...\n\n',
      },
    },
    {
      name: 'container crashed',
      body: {
        event: 'container_died',
        environment: 'docker-1',
        title: '[docker-1] Container Crashed',
        message:
          'Container Crashed\n\nAgent: docker-1\nContainer: web\nStatus: Exited unexpectedly with code 1.\n',
      },
    },
    {
      name: 'deployment failed',
      body: {
        event: 'deployment_failed',
        environment: 'docker-1',
        title: '[docker-1] Deployment failed: shop',
        message:
          'Deployment failed\nProject: shop\nAgent: docker-1\nSource: GitOps\nElapsed: 12s\n' +
          'Failure: Web service failed its health check\nRepository: example/app\nBranch: main\n' +
          'Commit: a1b2c3d → d4e5f6a\nMessage: Update web service\nChanged service: web: nginx:1.27 → nginx:1.28',
      },
    },
    {
      name: 'metrics alert',
      body: {
        event: 'metrics_alert',
        environment: 'docker-1',
        title: '[docker-1] Metrics Alert',
        message:
          'Metrics Alert\n\nAgent: docker-1\nMetric: Disk usage (/)\nValue: 94.2%\nStatus: Above 90% for 5 minute(s).\n',
      },
    },
  ],
};
