'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const vm = require('node:vm');

const runtime = require('../runtime');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

test('market remains usable when the chart CDN is unavailable', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'static', 'js', 'chart.js'), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(`${source}\n globalThis.TestChartManager = ChartManager.ChartManager;`, context);
  const container = {
    classList: { add(name) { this.value = name; } },
    textContent: '', clientWidth: 400, clientHeight: 300,
  };
  const chart = new context.TestChartManager(container);
  chart.setKline([{ time: '2026-09-11', open: 1, close: 2 }]);
  chart.setIndicators({ mas: {} });
  chart.toggle('ma', false);
  chart.resize();
  chart.destroy();
  assert.equal(container.classList.value, 'chart-unavailable');
  assert.match(container.textContent, /图表组件未能加载/);
});

test('desktop startup allows a bounded full-cache initialization window', () => {
  assert.equal(runtime.DEFAULT_STARTUP_TIMEOUT_MS, 60_000);
});

test('desktop window allows the collapsible research layout', () => {
  const main = fs.readFileSync(path.join(PROJECT_ROOT, 'electron', 'main.js'), 'utf8');
  assert.match(main, /minWidth:\s*760/);
  assert.match(main, /let theme = 'light'/);
  assert.match(main, /nativeTheme\.themeSource\s*=\s*theme/);
  assert.match(main, /backgroundColor: themes\[theme\]\.backgroundColor/);
  assert.match(main, /dark: \{ backgroundColor: '#101015'/);
  assert.match(main, /setTitleBarOverlay\(overlay\(\)\)/);
  assert.match(main, /backgroundColor:\s*'#FFFFFF'/);
  assert.match(main, /contextIsolation:\s*true/);
  assert.match(main, /sandbox:\s*true/);
  assert.match(main, /QTRADE_ELECTRON_PROFILE_DIR/);
  assert.match(main, /app\.setPath\('userData', isolatedProfile\)/);
});

function preflightOutput({
  python = 'C:\\Python312\\python.exe',
  version = '3.12.0',
  supported = true,
  missing = [],
} = {}) {
  return JSON.stringify({ python, version, supported, missing });
}

test('development and packaged runtime roots are deterministic', () => {
  const development = runtime.resolveRuntimePaths({
    dirname: path.join(PROJECT_ROOT, 'electron'),
  });
  assert.equal(development.root, PROJECT_ROOT);
  assert.equal(path.basename(development.serverScript), 'server.py');
  assert.equal(
    development.schedulerScript,
    path.join(PROJECT_ROOT, 'scripts', 'daily_update_1830.py')
  );
  assert.equal(path.basename(development.staticDir), 'static');
  assert.equal(path.basename(development.paperTradingDir), 'paper_trading');

  const packaged = runtime.resolveRuntimePaths({
    packaged: true,
    resourcesPath: path.join('C:', 'QTrade', 'resources'),
  });
  assert.equal(packaged.root, path.join('C:', 'QTrade', 'resources', 'qtrade'));
  assert.equal(packaged.staticDir, path.join(packaged.root, 'static'));
  assert.equal(
    packaged.schedulerScript,
    path.join(packaged.root, 'scripts', 'daily_update_1830.py')
  );
});

test('data directory priority separates development and packaged defaults', () => {
  const paths = { root: path.join(PROJECT_ROOT, 'runtime-root') };
  const userDataPath = path.join(PROJECT_ROOT, 'user-data');
  const configured = path.join(PROJECT_ROOT, 'configured-cache');

  assert.equal(
    runtime.resolveDataDirectory({ paths, packaged: false, userDataPath, env: {} }),
    path.join(paths.root, 'data', 'cache')
  );
  assert.equal(
    runtime.resolveDataDirectory({ paths, packaged: true, userDataPath, env: {} }),
    path.join(userDataPath, 'data', 'cache')
  );
  assert.equal(
    runtime.resolveDataDirectory({
      paths,
      packaged: false,
      userDataPath,
      env: { QTRADE_DATA_DIR: configured },
    }),
    path.resolve(configured)
  );
  assert.equal(
    runtime.resolveDataDirectory({
      paths,
      packaged: true,
      userDataPath,
      env: { QTRADE_DATA_DIR: configured },
    }),
    path.resolve(configured)
  );
});

test('factor library file stays under the Electron user-data directory', () => {
  const userDataPath = path.join(PROJECT_ROOT, 'user-data');
  assert.equal(
    runtime.resolveFactorLibraryFile(userDataPath),
    path.join(userDataPath, 'factor_library.json')
  );
  assert.throws(() => runtime.resolveFactorLibraryFile(''), /user-data directory/);
});

test('required packaged resources include the Python server and its local imports', () => {
  const paths = runtime.resolveRuntimePaths({ rootOverride: PROJECT_ROOT });
  const labels = runtime.requiredRuntimeResources(paths).map(([label]) => label);
  assert.deepEqual(labels, [
    'server.py',
    'scripts/daily_update_1830.py',
    'static/studio.html',
    'static/js/studio.js',
    'static/js/workbench.js',
    'static/js/review.js',
    'static/css/studio.css',
    'static/vendor/lightweight-charts-4.2.1.js',
    'qtrade_factors/studio.py',
    'qtrade_factors/review.py',
    'static/index.html',
    'paper_trading/engine.py',
    'qtrade_base_bridge.py',
    'factors.py',
    'qtrade_adapters/deepseek_harness/portal_refresh.py',
    'qtrade_adapters/deepseek_harness/next_day_probability.py',
    'static/probability.html',
    'static/js/probability.js',
    'static/css/probability.css',
  ]);
  assert.doesNotThrow(() => runtime.assertRuntimeResources(paths));
});

test('packaging includes the QTrade-owned chat adapter without third-party secrets', () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, 'electron', 'package.json'), 'utf8')
  );
  const adapterResource = packageJson.build.extraResources.find((resource) => (
    resource.from === '../qtrade_adapters' && resource.to === 'qtrade/qtrade_adapters'
  ));
  assert.ok(adapterResource);
  assert.ok(adapterResource.filter.includes('**/*.py'));
  assert.ok(adapterResource.filter.includes('!**/__pycache__/**'));
  assert.ok(adapterResource.filter.includes('!**/*.pyc'));
  for (const moduleName of ['__init__.py', 'config.py', 'context.py', 'service.py']) {
    assert.equal(fs.existsSync(path.join(
      PROJECT_ROOT,
      'qtrade_adapters',
      'deepseek_chat',
      moduleName
    )), true, moduleName);
  }
  assert.equal(JSON.stringify(packageJson.build.extraResources).includes('credentials'), false);
  assert.equal(JSON.stringify(packageJson.build.extraResources).includes('third_party'), false);
});

test('resource preflight rejects a missing packaged scheduler script', () => {
  const paths = runtime.resolveRuntimePaths({ rootOverride: PROJECT_ROOT });
  assert.throws(
    () => runtime.assertRuntimeResources(paths, {
      existsSync: (resourcePath) => resourcePath !== paths.schedulerScript,
    }),
    /scripts\/daily_update_1830\.py/
  );
});

test('Python discovery honors QTRADE_PYTHON without shell parsing', async () => {
  const calls = [];
  const configured = 'C:\\Program Files\\Python312\\python.exe';
  const candidate = await runtime.findPython({
    platform: 'win32',
    env: { QTRADE_PYTHON: configured },
    runProbe(command, args, options) {
      calls.push({ command, args, options });
      return {
        status: 0,
        error: null,
        stdout: preflightOutput({ python: configured }),
        stderr: '',
      };
    },
  });

  assert.equal(candidate.command, configured);
  assert.deepEqual(candidate.args, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].command, configured);
  assert.equal(calls[0].args.at(-2), '-c');
  assert.match(calls[0].args.at(-1), /sys\.version_info >= \(3, 10\)/);
});

test('Python version probe rejects pre-3.10 and accepts 3.10+', async () => {
  const candidate = { command: 'python', args: [] };
  const probeExpression = [];
  const oldPython = await runtime.probePython(candidate, {
    runProbe: (_command, args) => {
      probeExpression.push(args.at(-1));
      return {
        status: 1,
        error: null,
        stdout: preflightOutput({ supported: false, version: '3.9.18' }),
        stderr: '',
      };
    },
  });
  const supportedPython = await runtime.probePython(candidate, {
    runProbe: (_command, args) => {
      probeExpression.push(args.at(-1));
      return {
        status: 0,
        error: null,
        stdout: preflightOutput(),
        stderr: '',
      };
    },
  });

  assert.equal(oldPython, false);
  assert.equal(supportedPython, true);
  assert.equal(probeExpression[0], probeExpression[1]);
  assert.match(probeExpression[0], /SystemExit/);
  assert.match(probeExpression[0], /sys\.version_info >= \(3, 10\)/);
});

test('Python discovery falls back to Windows py -3 and PATH python', async () => {
  const calls = [];
  const candidate = await runtime.findPython({
    platform: 'win32',
    env: {},
    runProbe(command, args) {
      calls.push({ command, args });
      return command === 'py'
        ? {
          status: 1,
          error: null,
          stdout: preflightOutput({ supported: false, version: '3.9.18' }),
          stderr: '',
        }
        : {
          status: 0,
          error: null,
          stdout: preflightOutput({ python: 'C:\\Python312\\python.exe' }),
          stderr: '',
        };
    },
  });

  assert.equal(candidate.command, 'python');
  assert.deepEqual(calls.map(({ command }) => command), ['py', 'python']);
  assert.deepEqual(calls[0].args.slice(0, 1), ['-3']);
});

test('Python discovery reports an actionable error for an unusable explicit candidate', async () => {
  await assert.rejects(
    () => runtime.findPython({
      platform: 'win32',
      env: { QTRADE_PYTHON: 'missing-python.exe' },
      runProbe: () => ({ status: 1, error: null }),
    }),
    /QTRADE_PYTHON is explicitly configured.*Python path\/source: missing-python\.exe/
  );
});

test('Python preflight defaults to pandas and akshare without shell execution', async () => {
  const calls = [];
  const candidate = { command: 'python', args: [] };
  const result = await runtime.probePythonDetails(candidate, {
    runProbe(command, args, options) {
      calls.push({ command, args, options });
      return {
        status: 0,
        error: null,
        stdout: preflightOutput(),
        stderr: '',
      };
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.requiredModules, ['pandas', 'akshare']);
  assert.equal(calls[0].options.shell, false);
  assert.match(calls[0].args.at(-1), /importlib\.import_module/);
  assert.match(calls[0].args.at(-1), /"pandas"/);
  assert.match(calls[0].args.at(-1), /"akshare"/);
});

test('Python preflight retries one timeout and accepts a successful second attempt', async () => {
  const calls = [];
  const candidate = { command: 'python', args: [] };
  const result = await runtime.probePythonDetails(candidate, {
    runProbe(command, args, options) {
      calls.push({ command, args, options });
      if (calls.length === 1) {
        return {
          status: null,
          error: { code: 'ETIMEDOUT', message: 'spawnSync python ETIMEDOUT' },
          stdout: '',
          stderr: '',
        };
      }
      return {
        status: 0,
        error: null,
        stdout: preflightOutput(),
        stderr: '',
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(({ options }) => options.timeout), [
    runtime.DEFAULT_PYTHON_PREFLIGHT_TIMEOUT_MS,
    runtime.DEFAULT_PYTHON_PREFLIGHT_TIMEOUT_MS,
  ]);
  assert.deepEqual(calls.map(({ options }) => options.shell), [false, false]);
});

test('Python preflight reports bounded timeout failure without a version error', async () => {
  const configured = 'C:\\Program Files\\Python312\\python.exe';
  const calls = [];
  await assert.rejects(
    () => runtime.findPython({
      platform: 'win32',
      env: { QTRADE_PYTHON: configured },
      runProbe(command, args, options) {
        calls.push({ command, args, options });
        return {
          status: null,
          error: { code: 'ETIMEDOUT', message: 'spawnSync python ETIMEDOUT' },
          stdout: '',
          stderr: '',
        };
      },
    }),
    (error) => (
      error.message.includes('QTRADE_PYTHON is explicitly configured')
      && error.message.includes(`Python path/source: ${configured}`)
      && error.message.includes(
        `Python preflight timed out after ${runtime.DEFAULT_PYTHON_PREFLIGHT_TIMEOUT_MS} ms`
      )
      && error.message.includes('(attempts: 2)')
      && error.message.includes('Install Python 3.10+')
      && error.message.includes('retry')
      && !error.message.includes('below 3.10')
    )
  );
  assert.equal(calls.length, runtime.MAX_PYTHON_PREFLIGHT_ATTEMPTS);
  assert.deepEqual(calls.map(({ command }) => command), [configured, configured]);
});

test('Python preflight does not retry version or ordinary spawn failures', async () => {
  const scenarios = [
    {
      name: 'unsupported version',
      result: {
        status: 1,
        error: null,
        stdout: preflightOutput({ supported: false, version: '3.9.18' }),
        stderr: '',
      },
    },
    {
      name: 'ordinary spawn error',
      result: {
        status: null,
        error: { code: 'ENOENT', message: 'spawn python ENOENT' },
        stdout: '',
        stderr: '',
      },
    },
    {
      name: 'nonzero exit',
      result: {
        status: 1,
        error: null,
        stdout: preflightOutput(),
        stderr: 'preflight failed',
      },
    },
  ];

  for (const scenario of scenarios) {
    let calls = 0;
    const details = await runtime.probePythonDetails(
      { command: 'python', args: [] },
      { runProbe: () => { calls += 1; return scenario.result; } }
    );
    assert.equal(details.ok, false, scenario.name);
    assert.equal(details.timedOut, false, scenario.name);
    assert.equal(calls, 1, scenario.name);
  }
});

test('Python preflight retry policy is bounded and uses the 15 second timeout', async () => {
  assert.equal(runtime.DEFAULT_PYTHON_PREFLIGHT_TIMEOUT_MS, 15_000);
  assert.equal(runtime.MAX_PYTHON_PREFLIGHT_ATTEMPTS, 2);
});

test('Python preflight reports missing modules and explicit paths do not fall back', async () => {
  const configured = 'C:\\Users\\ASUS\\Apps\\QTrade\\runtime\\.venv\\Scripts\\python.exe';
  const calls = [];
  await assert.rejects(
    () => runtime.findPython({
      platform: 'win32',
      env: { QTRADE_PYTHON: configured },
      runProbe(command, args) {
        calls.push({ command, args });
        return {
          status: 1,
          error: null,
          stdout: preflightOutput({
            python: configured,
            missing: ['akshare'],
          }),
          stderr: '',
        };
      },
    }),
    (error) => (
      /QTRADE_PYTHON is explicitly configured/.test(error.message)
      && /missing modules: akshare/.test(error.message)
      && error.message.includes(`Python path/source: ${configured}`)
      && /Do not silently switch interpreters/.test(error.message)
    )
  );
  assert.deepEqual(calls.map(({ command }) => command), [configured]);
});

test('Python preflight required modules can be injected for isolated tools', async () => {
  let script = '';
  const candidate = await runtime.findPython({
    env: { QTRADE_PYTHON: 'test-python' },
    requiredModules: ['pandas'],
    runProbe: (_command, args) => {
      script = args.at(-1);
      return {
        status: 0,
        error: null,
        stdout: preflightOutput(),
        stderr: '',
      };
    },
  });

  assert.equal(candidate.command, 'test-python');
  assert.match(script, /"pandas"/);
  assert.doesNotMatch(script, /"akshare"/);
});

test('non-Windows Python discovery uses python3 before python', () => {
  assert.deepEqual(
    runtime.pythonCandidates({ platform: 'linux', env: {} }).map((candidate) => candidate.command),
    ['python3', 'python']
  );
});

test('health validation rejects unrelated HTTP services', () => {
  assert.equal(
    runtime.parseHealthPayload(200, JSON.stringify({ status: 'ok', mode: 'csv', symbols: 1 })).ok,
    true
  );
  assert.equal(runtime.parseHealthPayload(200, JSON.stringify({ status: 'ok' })).ok, false);
  assert.equal(
    runtime.parseHealthPayload(200, JSON.stringify({ status: 'ok', mode: 'html', symbols: 1 })).ok,
    false
  );
  assert.equal(runtime.parseHealthPayload(200, '<html>not qtrade</html>').ok, false);
  assert.equal(
    runtime.parseHealthPayload(503, JSON.stringify({ status: 'ok', mode: 'csv', symbols: 1 })).ok,
    false
  );
});

test('backend arguments are argv-only and include safe local-mode flags', () => {
  const args = runtime.buildServerArguments({
    python: { args: ['-3'] },
    serverScript: 'C:\\QTrade Root\\server.py',
    port: 43210,
    dataDir: 'C:\\QTrade Data\\cache',
    factorLibraryFile: 'C:\\Users\\Test\\AppData\\factor_library.json',
    csvOnly: true,
  });
  assert.deepEqual(args, [
    '-3', '-X', 'utf8', 'C:\\QTrade Root\\server.py',
    '--port', '43210', '--no-browser', '--single-instance',
    '--data-dir', 'C:\\QTrade Data\\cache',
    '--factor-library-file', 'C:\\Users\\Test\\AppData\\factor_library.json',
    '--csv-only',
  ]);
});

test('factor library storage is passed separately from the data cache', () => {
  const args = runtime.buildServerArguments({
    python: { args: [] },
    serverScript: 'server.py',
    port: 43211,
    factorLibraryFile: 'C:\\QTrade User Data\\factor_library.json',
  });
  assert.deepEqual(args.slice(-2), [
    '--factor-library-file', 'C:\\QTrade User Data\\factor_library.json',
  ]);
});

test('backend arguments pass the server-owned state directory explicitly', () => {
  const args = runtime.buildServerArguments({
    python: { args: [] },
    serverScript: 'server.py',
    port: 43212,
    stateDir: 'C:\\Users\\Test\\AppData\\state',
    userDataDir: 'C:\\Users\\Test\\AppData',
  });
  assert.deepEqual(args.slice(-4), [
    '--state-dir', 'C:\\Users\\Test\\AppData\\state',
    '--user-data-dir', 'C:\\Users\\Test\\AppData',
  ]);
});

test('cleanup is idempotent for repeated callers', async () => {
  let calls = 0;
  const cleanup = runtime.createIdempotentCleanup(async () => {
    calls += 1;
  });
  const first = cleanup();
  const second = cleanup();
  assert.equal(first, second);
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test('child cleanup does not issue duplicate kills', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killCalls = 0;
  child.kill = () => {
    child.killCalls += 1;
    child.exitCode = 0;
    child.signalCode = null;
    child.emit('exit', 0, null);
    child.emit('close', 0);
    return true;
  };

  const stop = runtime.createChildStopper(child);
  await Promise.all([stop(), stop()]);
  assert.equal(child.killCalls, 1);
});

test('manual update shutdown uses the fixed local stop endpoint', async () => {
  const request = new EventEmitter();
  const observed = { options: null, body: null };
  request.end = (body) => {
    observed.body = body;
    observed.callback({ statusCode: 200, resume() {} });
  };
  const result = await runtime.requestManualUpdateStop({
    host: '127.0.0.1',
    port: 43213,
    requestImpl(options, callback) {
      observed.options = options;
      observed.callback = callback;
      return request;
    },
  });

  assert.equal(result, true);
  assert.equal(observed.options.host, '127.0.0.1');
  assert.equal(observed.options.port, 43213);
  assert.equal(observed.options.path, '/api/update/run/stop');
  assert.equal(observed.options.method, 'POST');
  assert.equal(observed.options.agent, false);
  assert.equal(observed.body, '{}');
});

test('backend stop performs the graceful handshake once and carries stateDir', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = 0;
  child.kill = () => {
    child.killCalls += 1;
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0);
    return true;
  };
  let spawnArgs;
  const shutdowns = [];
  const running = await runtime.startBackend({
    paths: runtime.resolveRuntimePaths({ rootOverride: PROJECT_ROOT }),
    python: { command: 'test-python', args: [] },
    stateDir: 'C:\\Users\\Test\\AppData\\state',
    userDataDir: 'C:\\Users\\Test\\AppData',
    spawnImpl: (command, args, options) => {
      assert.equal(options.windowsHide, true);
      assert.equal(options.shell, false);
      spawnArgs = { command, args };
      return child;
    },
    requestHealthImpl: async () => ({
      ok: true,
      payload: { status: 'ok', mode: 'csv', symbols: 0 },
    }),
    requestShutdownImpl: async (options) => { shutdowns.push(options); },
    startupTimeoutMs: 100,
    pollIntervalMs: 1,
  });

  assert.ok(spawnArgs.args.includes('--state-dir'));
  assert.equal(spawnArgs.args[spawnArgs.args.indexOf('--state-dir') + 1], 'C:\\Users\\Test\\AppData\\state');
  assert.ok(spawnArgs.args.includes('--user-data-dir'));
  assert.equal(spawnArgs.args[spawnArgs.args.indexOf('--user-data-dir') + 1], 'C:\\Users\\Test\\AppData');
  await Promise.all([running.stop(), running.stop()]);
  assert.equal(shutdowns.length, 1);
  assert.equal(shutdowns[0].port, running.port);
  assert.equal(shutdowns[0].timeoutMs, 1_500);
  assert.equal(child.killCalls, 1);
});

test('backend startup timeout stops the child process', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = 0;
  child.kill = () => {
    child.killCalls += 1;
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0);
    return true;
  };

  await assert.rejects(
    runtime.startBackend({
      paths: runtime.resolveRuntimePaths({ rootOverride: PROJECT_ROOT }),
      python: { command: 'test-python', args: [] },
      spawnImpl: () => child,
      requestHealthImpl: async () => ({ ok: false, reason: 'test backend is not ready' }),
      startupTimeoutMs: 10,
      pollIntervalMs: 1,
    }),
    /health check timed out/
  );
  assert.equal(child.killCalls, 1);
});

test('preload, package resources, and launcher are present and portable', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'electron', 'package.json'), 'utf8'));
  assert.equal(packageJson.main, 'main.js');
  assert.ok(packageJson.build.files.includes('startup.html'));
  assert.ok(fs.existsSync(path.join(PROJECT_ROOT, 'electron', 'startup.html')));
  assert.ok(fs.existsSync(path.join(PROJECT_ROOT, 'electron', packageJson.main)));
  assert.ok(fs.existsSync(path.join(PROJECT_ROOT, 'electron', 'preload.js')));
  const mainSource = fs.readFileSync(path.join(PROJECT_ROOT, 'electron', 'main.js'), 'utf8');
  assert.match(mainSource, /dialog\.showErrorBox/);
  assert.match(mainSource, /slice\(0, 240\)/);
  assert.match(mainSource, /stateDir: path\.join\(userDataPath, 'state'\)/);
  const adapterEntry = packageJson.build.extraResources.find(
    (entry) => entry.to === 'qtrade/qtrade_adapters'
  );
  assert.deepEqual(adapterEntry, {
    from: '../qtrade_adapters',
    to: 'qtrade/qtrade_adapters',
    filter: [
      '**/*.py',
      '!**/__pycache__/**',
      '!**/*.pyc',
    ],
  });
  for (const relativePath of [
    'qtrade_adapters/__init__.py',
    'qtrade_adapters/deepseek_harness/__init__.py',
    'qtrade_adapters/deepseek_harness/config.py',
    'qtrade_adapters/deepseek_harness/handler.py',
    'qtrade_adapters/deepseek_harness/decisions.py',
    'qtrade_adapters/deepseek_harness/market_data.py',
    'qtrade_adapters/deepseek_harness/freshness.py',
    'qtrade_adapters/deepseek_harness/factor_library.py',
    'qtrade_adapters/deepseek_harness/portal_refresh.py',
    'qtrade_adapters/deepseek_harness/next_day_probability.py',
    'qtrade_adapters/deepseek_harness/runtime.py',
  ]) {
    assert.ok(fs.existsSync(path.join(PROJECT_ROOT, relativePath)), relativePath);
  }
  const factorEntry = packageJson.build.extraResources.find(
    (entry) => entry.to === 'qtrade/qtrade_factors'
  );
  assert.deepEqual(factorEntry, {
    from: '../qtrade_factors',
    to: 'qtrade/qtrade_factors',
    filter: [
      '**/*.py',
      '!**/__pycache__/**',
      '!**/*.pyc',
    ],
  });
  for (const relativePath of [
    'qtrade_factors/__init__.py',
    'qtrade_factors/common.py',
    'qtrade_factors/price_volume.py',
    'qtrade_factors/classic.py',
    'qtrade_factors/empirical.py',
    'qtrade_factors/registry.py',
    'qtrade_factors/scoring.py',
  ]) {
    assert.ok(fs.existsSync(path.join(PROJECT_ROOT, relativePath)), relativePath);
  }
  assert.ok(packageJson.build.extraResources.some((entry) => entry.to === 'qtrade/static'));
  for (const relativePath of [
    'static/control.html',
    'static/probability.html',
    'static/js/control.js',
    'static/js/probability.js',
    'static/css/control-console.css',
    'static/css/probability.css',
  ]) {
    assert.ok(fs.existsSync(path.join(PROJECT_ROOT, relativePath)), relativePath);
  }
  const schedulerEntry = packageJson.build.extraResources.find(
    (entry) => entry.to === 'qtrade/scripts/daily_update_1830.py'
  );
  assert.deepEqual(schedulerEntry, {
    from: '../scripts/daily_update_1830.py',
    to: 'qtrade/scripts/daily_update_1830.py',
    filter: [
      '**/*.py',
      '!**/__pycache__/**',
      '!**/*.pyc',
    ],
  });
  assert.equal(
    packageJson.build.extraResources.filter((entry) => entry.to.startsWith('qtrade/scripts/')).length,
    1
  );
  assert.deepEqual(
    schedulerEntry.filter.filter((pattern) => !pattern.startsWith('!')),
    ['**/*.py']
  );
  assert.ok(schedulerEntry.filter.includes('!**/__pycache__/**'));
  assert.ok(schedulerEntry.filter.includes('!**/*.pyc'));
  const paperTradingEntry = packageJson.build.extraResources.find(
    (entry) => entry.to === 'qtrade/paper_trading'
  );
  assert.deepEqual(paperTradingEntry, {
    from: '../paper_trading',
    to: 'qtrade/paper_trading',
    filter: [
      '**/*.py',
      '!**/__pycache__/**',
      '!**/*.pyc',
    ],
  });
  assert.deepEqual(
    paperTradingEntry.filter.filter((pattern) => !pattern.startsWith('!')),
    ['**/*.py']
  );
  assert.ok(paperTradingEntry.filter.includes('!**/__pycache__/**'));
  assert.ok(paperTradingEntry.filter.includes('!**/*.pyc'));
  for (const relativePath of [
    'paper_trading/__init__.py',
    'paper_trading/engine.py',
    'paper_trading/market_data.py',
    'paper_trading/service.py',
  ]) {
    assert.ok(fs.existsSync(path.join(PROJECT_ROOT, relativePath)), relativePath);
  }

  const launcher = fs.readFileSync(path.join(PROJECT_ROOT, 'qtrade_electron.bat'), 'utf8');
  assert.doesNotMatch(launcher, /C:\\Users\\ASUS/i);
  assert.match(launcher, /call\s+npm/i);
  assert.match(launcher, /exit\s+\/b\s+%EXIT_CODE%/i);
  if (process.platform === 'win32') {
    const bytes = fs.readFileSync(path.join(PROJECT_ROOT, 'qtrade_electron.bat'));
    assert.ok(bytes.includes(Buffer.from([13, 10])), 'Windows CMD launcher should contain CRLF');
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] === 10) assert.equal(bytes[index - 1], 13, 'launcher contains lone LF');
    }
  }
});

test('Windows launcher propagates npm failure codes', { skip: process.platform !== 'win32' }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qtrade-electron-bat-test-'));
  try {
    const fakeNpm = path.join(tempRoot, 'npm.cmd');
    fs.writeFileSync(fakeNpm, '@echo off\r\nexit /b 17\r\n', 'utf8');
    const result = spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/c', path.join(PROJECT_ROOT, 'qtrade_electron.bat')],
      {
        cwd: PROJECT_ROOT,
        env: { ...process.env, PATH: `${tempRoot};${process.env.PATH || ''}` },
        encoding: 'utf8',
        windowsHide: true,
      }
    );
    assert.equal(result.status, 17, result.stderr || result.stdout);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('portable launch finds the adjacent runtime and honors explicit overrides', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qtrade-direct-'));
  try {
    const exe = path.join(root, 'apps', 'release', 'QTrade.exe');
    const python = path.join(root, 'apps', 'runtime', '.venv', 'Scripts', 'python.exe');
    const base = path.join(root, 'project', 'third_party', 'deepseek-harness-quant');
    assert.deepEqual(runtime.resolveDesktopEnv(exe, {}), {});
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    fs.mkdirSync(base, { recursive: true });
    assert.deepEqual(runtime.resolveDesktopEnv(exe, {}), {
      QTRADE_PYTHON: fs.realpathSync.native(python),
      QTRADE_BASE_DIR: fs.realpathSync.native(base),
    });
    const overrides = { QTRADE_PYTHON: 'custom', QTRADE_BASE_DIR: 'custom-data' };
    assert.deepEqual(runtime.resolveDesktopEnv(exe, overrides), overrides);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('closing during preflight cancels discovery without launching a fallback', async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(runtime.findPython({
    platform: 'win32', env: {}, signal: controller.signal,
    runProbe: async () => {
      attempts++;
      controller.abort();
      return { status: 1 };
    },
  }), { name: 'AbortError' });
  assert.equal(attempts, 1);
});

test('closing while waiting for health stops the backend immediately', async () => {
  const controller = new AbortController();
  const child = new EventEmitter();
  child.exitCode = child.signalCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
  await assert.rejects(runtime.startBackend({
    paths: runtime.resolveRuntimePaths({ rootOverride: PROJECT_ROOT }),
    python: { command: 'test-python', args: [] },
    signal: controller.signal,
    spawnImpl: () => child,
    requestHealthImpl: async () => {
      controller.abort();
      return { ok: true };
    },
    requestShutdownImpl: async () => {},
  }), /aborted/i);
  assert.equal(child.exitCode, 0);
});
