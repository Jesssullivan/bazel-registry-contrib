import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const registry = JSON.parse(fs.readFileSync(path.join(root, 'bazel_registry.json'), 'utf8'));
const status = registry.status ?? 'active';
const moduleBasePath = registry.module_base_path ?? 'modules';
const modulesDir = path.join(root, moduleBasePath);

// Modules left out of the aggregate audit, each with the reason. Keep this
// list to the minimum: every other active module stays in the graph so the
// audit can surface the next masked failure.
//
// dsa_study_packet@0.2.0 pulls rules_python 2.4.0, whose MODULE.bazel calls
// flag_alias, which Bazel 8.2.1 (bazelEstate.version) does not define. The
// producer fix is a bazel_compatibility >=9.0.0 release (0.2.1); until it lands
// the module cannot resolve under the estate Bazel in any aggregate graph.
const AUDIT_EXCLUDED_MODULES = new Map([
	[
		'dsa_study_packet',
		'rules_python 2.4.0 MODULE.bazel uses flag_alias, which Bazel 8.2.1 does not define',
	],
]);

function listModuleVersions() {
	if (status !== 'active') {
		return [];
	}

	return fs
		.readdirSync(modulesDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((moduleEntry) => {
			const moduleName = moduleEntry.name;
			const moduleDir = path.join(modulesDir, moduleName);
			const metadata = JSON.parse(fs.readFileSync(path.join(moduleDir, 'metadata.json'), 'utf8'));
			const yanked = metadata.yanked_versions ?? {};
			const versions = fs
				.readdirSync(moduleDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory() && !Object.hasOwn(yanked, entry.name))
				.map((entry) => entry.name)
				.sort((left, right) => {
					const leftParts = left.split('.').map(Number);
					const rightParts = right.split('.').map(Number);
					for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
						const delta = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
						if (delta !== 0) {
							return delta;
						}
					}
					return 0;
				});
			return { moduleName, version: versions.at(-1) };
		})
		.sort((left, right) =>
			`${left.moduleName}@${left.version}`.localeCompare(`${right.moduleName}@${right.version}`),
		);
}

const modules = listModuleVersions().filter(({ moduleName, version }) => {
	const reason = AUDIT_EXCLUDED_MODULES.get(moduleName);
	if (reason) {
		console.log(`Excluded from the aggregate audit: ${moduleName}@${version} (${reason}).`);
		return false;
	}
	return true;
});
if (modules.length === 0) {
	console.log('No active modules to smoke test.');
	process.exit(0);
}

const registryToken = process.env.TINYLAND_REGISTRY_GITHUB_TOKEN;
const githubToken = registryToken || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!registryToken && process.env.CI) {
	console.error(
		'Aggregate active-module smoke requires TINYLAND_REGISTRY_GITHUB_TOKEN in CI; private archive proof cannot skip or fall back to the repository-scoped GITHUB_TOKEN.',
	);
	process.exit(1);
}

function writeGitHubCredentialHelper(smokeDir) {
	if (!githubToken) {
		return [];
	}

	const helperPath = path.join(smokeDir, 'github-credential-helper.mjs');
	fs.writeFileSync(
		helperPath,
		`#!/usr/bin/env node
const token = process.env.TINYLAND_REGISTRY_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!token) process.exit(1);
process.stdout.write(JSON.stringify({
  headers: {
    Authorization: [\`Bearer \${token}\`],
    Accept: ['application/vnd.github+json'],
  },
}));
`,
		{ mode: 0o700 },
	);

	return [
		`--credential_helper=api.github.com=${helperPath}`,
	];
}

// Startup options for every Bazel call in the temporary workspace. The idle
// limit bounds the server if this process dies before the shutdown in the
// finally block runs (TIN-5770 R470).
const bazelStartupArgs = ['--max_idle_secs=120'];

// Find the launcher on PATH without running it. `bazel version` starts a
// Bazel JVM on every run (batch mode outside a workspace, a server under one).
// A PATH lookup runs nothing (TIN-5770 R472).
function isOnPath(command) {
	for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
		if (!dir) {
			continue;
		}
		const candidate = path.join(dir, command);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			if (fs.statSync(candidate).isFile()) {
				return true;
			}
		} catch {
			// Not in this PATH entry.
		}
	}
	return false;
}

function resolveBazelCommand() {
	for (const command of ['bazelisk', 'bazel']) {
		if (isOnPath(command)) {
			return { command, prefixArgs: [] };
		}
	}

	return { command: 'npx', prefixArgs: ['--yes', '@bazel/bazelisk'] };
}

const smokeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinyland-registry-smoke-'));
let exitCode = 0;
let bazel;
try {
	const credentialHelperArgs = writeGitHubCredentialHelper(smokeDir);
	bazel = resolveBazelCommand();
	const moduleBazel = [
		'module(name = "tinyland_registry_smoke", version = "0.0.0")',
		...modules.map(
			({ moduleName, version }) => `bazel_dep(name = "${moduleName}", version = "${version}")`,
		),
		'',
	].join('\n');
	fs.writeFileSync(path.join(smokeDir, 'MODULE.bazel'), moduleBazel);
	fs.writeFileSync(path.join(smokeDir, '.bazelversion'), fs.readFileSync(path.join(root, '.bazelversion')));

	const result = spawnSync(
		bazel.command,
		[
			...bazel.prefixArgs,
			...bazelStartupArgs,
			'mod',
			'graph',
			...credentialHelperArgs,
			`--registry=file://${root}`,
			'--registry=https://bcr.bazel.build',
		],
		{
			cwd: smokeDir,
			encoding: 'utf8',
		},
	);

	if (result.error) {
		process.stderr.write(`${result.error.message}\n`);
		exitCode = 1;
	} else if (result.status !== 0) {
		process.stderr.write(result.stdout ?? '');
		process.stderr.write(result.stderr ?? '');
		exitCode = result.status ?? 1;
	} else {
		console.log(
			`Resolved active registry modules: ${modules
				.map(({ moduleName, version }) => `${moduleName}@${version}`)
				.join(', ')}`,
		);
	}
} finally {
	// Stop this workspace's server before its directory goes away. A failed
	// shutdown does not change the result: the idle limit still applies.
	// process.exit is deferred until here so this block always runs.
	if (bazel) {
		spawnSync(bazel.command, [...bazel.prefixArgs, ...bazelStartupArgs, 'shutdown'], {
			cwd: smokeDir,
			stdio: 'ignore',
		});
	}
	fs.rmSync(smokeDir, { recursive: true, force: true });
}

process.exit(exitCode);
