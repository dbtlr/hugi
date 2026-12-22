import { expect, test } from 'bun:test';

import { mockProcess } from '@loomcli/testing';

import { createApp } from '../app';

const VALID = 'repositories: [dbtlr/hugi]\nallowlist: [dbtlr]\npoll_interval: 30\n';
const WITH_PATH = `${VALID}path: [/opt/homebrew/bin, /usr/bin]\n`;

/** Runs `hugi` with the given files by path; any other path is missing. */
async function hugi(
  argv: string[],
  files: Record<string, string>,
  env: Record<string, string> = {},
) {
  const tried: string[] = [];
  const mock = mockProcess({ argv, env: { HOME: '/home/mock', ...env }, stdin: '' });
  const exitCode = await createApp(
    {},
    {
      cpuCount: 6,
      readText: async (path) => {
        tried.push(path);
        const text = files[path];
        if (text === undefined) {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        return text;
      },
    },
  ).run({ process: mock });
  return { exitCode, stderr: mock.stderr.text, stdout: mock.stdout.text, tried };
}

test('a valid file exits 0 and prints the effective configuration', async () => {
  const { exitCode, stdout } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': VALID,
  });
  expect(exitCode).toBe(0);
  expect(stdout).toContain('configuration: /c.yaml (valid)');
  expect(stdout).toContain('  - dbtlr/hugi');
  expect(stdout).toContain('poll_interval: 30');
  expect(stdout).toContain('quiet_host: load limit 12, max wait 1800 s');
  expect(stdout).toContain('vm: 4 cpus, 4 GB memory');
  expect(stdout).toContain('runs: keep 30 days, up to 5 GB');
  expect(stdout).toContain('github_app: not configured');
  expect(stdout).toContain('web: not configured');
  expect(stdout).not.toContain('path');
});

test('a configured web prints its port and the origin, a trailing slash dropped', async () => {
  const { stdout } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': `${VALID}web:\n  port: 8470\n  url: https://hugi.example.ts.net/\n`,
  });
  expect(stdout).toContain('web: port 8470, url https://hugi.example.ts.net\n');
});

test('a refused web fails the check, naming the key', async () => {
  const { exitCode, stderr } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': `${VALID}web:\n  port: 80\n  url: https://hugi.example.ts.net\n`,
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain('web.port: must be between 1024 and 65535');
});

test('a configured github_app prints its id and key path', async () => {
  const { stdout } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': `${VALID}github_app:\n  app_id: 7\n  private_key_path: ~/app.pem\n`,
  });
  expect(stdout).toContain('github_app: 7, key ~/app.pem');
});

test('a configuration that still sets path is refused, naming the key', async () => {
  const { exitCode, stderr } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': WITH_PATH,
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain('path: is not a known key');
});

test('an empty allowlist prints as none', async () => {
  const { stdout } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': 'repositories: [a/b]\nallowlist: []\n',
  });
  expect(stdout).toContain('allowlist: (none)');
});

test('--format json prints the path and the configuration', async () => {
  const { exitCode, stdout } = await hugi(
    ['config', 'check', '--config', '/c.yaml', '--format', 'json'],
    {
      '/c.yaml': VALID,
    },
  );
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout)).toEqual({
    config: {
      allowlist: ['dbtlr'],
      pollIntervalSeconds: 30,
      quietHost: { loadLimit: 12, maxWaitSeconds: 1800 },
      repositories: ['dbtlr/hugi'],
      runs: { maxAgeDays: 30, maxSizeGb: 5 },
      vm: { cpus: 4, memoryGb: 4 },
    },
    path: '/c.yaml',
  });
});

test('without --config the file is HUGI_CONFIG, else the XDG default under home', async () => {
  const fromEnv = await hugi(
    ['config', 'check'],
    { '/env.yaml': VALID },
    { HUGI_CONFIG: '/env.yaml' },
  );
  expect(fromEnv.exitCode).toBe(0);
  const fromDefault = await hugi(['config', 'check'], {});
  expect(fromDefault.tried).toEqual(['/home/mock/.config/hugi/config.yaml']);
});

test('a missing file exits 1 and names the path and how to point Hugi at a configuration', async () => {
  const { exitCode, stderr, stdout } = await hugi(
    ['config', 'check', '--config', '/nope.yaml'],
    {},
  );
  expect(exitCode).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('/nope.yaml');
  expect(stderr).toContain('HUGI_CONFIG');
});

test('a refused file exits 1 and names the key path', async () => {
  const { exitCode, stderr } = await hugi(['config', 'check', '--config', '/c.yaml'], {
    '/c.yaml': 'repositories: [a/b, nope]\nallowlist: []\n',
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain('repositories[1]');
});
