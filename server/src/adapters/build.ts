import { build, type Message, type Plugin } from 'esbuild';
import { isAbsolute, join, relative, resolve } from 'node:path';

export interface AdapterBundle {
  // CommonJS that sets module.exports.
  code: string;
  // Source map with sources relative to the adapter folder.
  map: string;
}

export type BundleResult = { ok: true; bundle: AdapterBundle } | { ok: false; error: string };

// Time limit of one esbuild run.
export const BUILD_TIMEOUT_MS = 30_000;

// Rejects when the promise has not settled in time.
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Adapter files may import only other files inside their own folder: no packages, no
// Node built-ins, nothing outside.
function folderOnly(root: string): Plugin {
  return {
    name: 'adapter-folder-only',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return undefined;
        if (!args.path.startsWith('./') && !args.path.startsWith('../')) {
          return {
            errors: [
              {
                text: `Adapters cannot import "${args.path}"; only files in the adapters folder can be imported`,
              },
            ],
          };
        }
        const inside = relative(root, resolve(args.resolveDir, args.path));
        if (inside.startsWith('..') || isAbsolute(inside)) {
          return { errors: [{ text: `"${args.path}" is outside the adapters folder` }] };
        }
        return undefined;
      });
    },
  };
}

// One line per problem: file:line:column: text.
function formatMessages(root: string, messages: Message[]): string {
  return messages
    .map((message) => {
      const at = message.location;
      if (!at) return message.text;
      const file = relative(root, resolve(root, at.file)) || at.file;
      return `${file}:${at.line}:${at.column + 1}: ${message.text}`;
    })
    .join('\n');
}

// Bundles one adapter file and the files it imports into a single script.
export async function bundleAdapter(
  file: string,
  root: string,
  timeoutMs = BUILD_TIMEOUT_MS,
): Promise<BundleResult> {
  try {
    const running = build({
      entryPoints: [file],
      absWorkingDir: root,
      outfile: join(root, 'adapter.bundle.js'),
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'neutral',
      target: 'node22',
      sourcemap: 'external',
      sourcesContent: false,
      legalComments: 'none',
      logLevel: 'silent',
      tsconfigRaw: '{}',
      loader: { '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts', '.mts': 'ts', '.json': 'json' },
      plugins: [folderOnly(root)],
    });
    const result = await withTimeout(running, timeoutMs, 'Building the adapter');
    const code = result.outputFiles.find((output) => output.path.endsWith('.js'))?.text;
    const map = result.outputFiles.find((output) => output.path.endsWith('.map'))?.text;
    if (code === undefined || map === undefined) return { ok: false, error: 'esbuild produced no output' };
    return { ok: true, bundle: { code, map } };
  } catch (error) {
    const errors = (error as { errors?: Message[] }).errors;
    if (errors?.length) return { ok: false, error: formatMessages(root, errors) };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
