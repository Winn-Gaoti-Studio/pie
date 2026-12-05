import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const AGENT_DIR = join(REPO_ROOT, "agent");
const EXTENSIONS_DIR = join(AGENT_DIR, "extensions");
const INSTALL_SCRIPT = join(REPO_ROOT, "scripts", "install.sh");

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

function resolveExtensionEntries(dir: string): string[] | null {
	const packageJsonPath = join(dir, "package.json");
	if (existsSync(packageJsonPath)) {
		const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
			pi?: { extensions?: unknown };
		};
		if (Array.isArray(pkg.pi?.extensions) && pkg.pi.extensions.length > 0) {
			const entries = pkg.pi.extensions
				.filter((entry): entry is string => typeof entry === "string")
				.map((entry) => resolve(dir, entry))
				.filter((entry) => existsSync(entry));
			if (entries.length > 0) return entries;
		}
	}
	for (const indexName of ["index.ts", "index.js"]) {
		const indexPath = join(dir, indexName);
		if (existsSync(indexPath)) return [indexPath];
	}
	return null;
}

// Follow the one-level rules of Pi in core/extensions/loader.ts.
function discoverExtensionsInDir(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const discovered: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const entryPath = join(dir, entry.name);
		if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
			discovered.push(entryPath);
			continue;
		}
		if (entry.isDirectory() || entry.isSymbolicLink()) {
			const entries = resolveExtensionEntries(entryPath);
			if (entries) discovered.push(...entries);
		}
	}
	return discovered.sort();
}

function createPiStubHooks() {
	const stubs = mkdtempSync(join(tmpdir(), "pi-extension-stubs-"));
	writeFileSync(
		join(stubs, "pi-ai.mjs"),
		"export const getSupportedThinkingLevels = () => ['off'];\n",
	);
	writeFileSync(
		join(stubs, "pi-ai-compat.mjs"),
		"export const completeSimple = async () => ({ content: [], stopReason: 'stop' });\n",
	);
	writeFileSync(
		join(stubs, "pi-coding-agent.mjs"),
		[
			"export class CustomEditor {}",
			"export class DynamicBorder {}",
			"const makeTool = (name) => () => ({ name, label: name, parameters: {} });",
			"export const createBashToolDefinition = makeTool('bash');",
			"export const createEditToolDefinition = makeTool('edit');",
			"export const createFindToolDefinition = makeTool('find');",
			"export const createGrepToolDefinition = makeTool('grep');",
			"export const createLsToolDefinition = makeTool('ls');",
			"export const createReadToolDefinition = makeTool('read');",
			"export const createWriteToolDefinition = makeTool('write');",
		].join("\n"),
	);
	writeFileSync(
		join(stubs, "pi-tui.mjs"),
		[
			"export class Container {}",
			"export class Input {}",
			"export class SelectList {}",
			"export class Text {}",
			"export const visibleWidth = (value) => value.length;",
			"export const truncateToWidth = (value, width) => value.slice(0, width);",
		].join("\n"),
	);

	const stubUrls = new Map([
		["@earendil-works/pi-ai", pathToFileURL(join(stubs, "pi-ai.mjs")).href],
		["@earendil-works/pi-ai/compat", pathToFileURL(join(stubs, "pi-ai-compat.mjs")).href],
		["@earendil-works/pi-coding-agent", pathToFileURL(join(stubs, "pi-coding-agent.mjs")).href],
		["@earendil-works/pi-tui", pathToFileURL(join(stubs, "pi-tui.mjs")).href],
	]);
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			const url = stubUrls.get(specifier);
			return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
		},
	});
	return () => {
		hooks.deregister();
		rmSync(stubs, { recursive: true, force: true });
	};
}

async function assertAllDiscoveredExportFactories(extensionsDir: string) {
	const discovered = discoverExtensionsInDir(extensionsDir);
	assert.ok(discovered.length > 0, `Expected at least one extension in ${extensionsDir}`);
	const cleanup = createPiStubHooks();
	const stamp = `${Date.now()}-${Math.random()}`;
	try {
		for (const entryPath of discovered) {
			const moduleUrl = `${pathToFileURL(entryPath).href}?pi-ext-check=${stamp}`;
			const loaded = await import(moduleUrl);
			assert.equal(
				typeof loaded.default,
				"function",
				`Expected default factory export in ${relative(extensionsDir, entryPath)}`,
			);
		}
	} finally {
		cleanup();
	}
	return discovered;
}

function runInstaller(homeDir: string, targetDir: string) {
	execFileSync("bash", [INSTALL_SCRIPT], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: homeDir,
			PI_AGENT_HOME: targetDir,
		},
	});
}

test("every auto-discovered entry in agent/extensions exports a default factory function", async () => {
	assert.equal(existsSync(join(EXTENSIONS_DIR, "git-status-monitor.ts")), false);
	assert.equal(existsSync(join(EXTENSIONS_DIR, "lib", "git-status-monitor.ts")), true);
	assert.equal(resolveExtensionEntries(join(EXTENSIONS_DIR, "lib")), null);
	assert.equal(resolveExtensionEntries(join(EXTENSIONS_DIR, "session-auto-title")), null);

	const discovered = await assertAllDiscoveredExportFactories(EXTENSIONS_DIR);
	const settings = JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8")) as {
		extensions: string[];
	};
	const configured = settings.extensions.map((entry) => resolve(AGENT_DIR, entry)).sort();
	assert.deepEqual(discovered, configured);
});

test("install.sh removes retired extensions/git-status-monitor.ts on upgrade and keeps local files", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-install-upgrade-"));
	try {
		const homeDir = join(root, "home");
		const targetDir = join(homeDir, ".pi", "agent");
		const targetExtensionsDir = join(targetDir, "extensions");
		mkdirSync(targetExtensionsDir, { recursive: true });

		const helperSource = readFileSync(join(EXTENSIONS_DIR, "lib", "git-status-monitor.ts"), "utf8");
		writeFileSync(join(targetExtensionsDir, "git-status-monitor.ts"), helperSource);
		writeFileSync(
			join(targetExtensionsDir, "starship-statusline.ts"),
			'import { createGitStatusMonitor } from "./git-status-monitor.ts";\nexport default function () { void createGitStatusMonitor; }\n',
		);
		const customExtension = "export default function localCustomExtension() {}\n";
		writeFileSync(join(targetExtensionsDir, "local-custom.ts"), customExtension);
		const authState = '{"provider":"local"}\n';
		writeFileSync(join(targetDir, "auth.json"), authState);

		runInstaller(homeDir, targetDir);

		assert.equal(existsSync(join(targetExtensionsDir, "git-status-monitor.ts")), false);
		assert.equal(
			readFileSync(join(targetExtensionsDir, "lib", "git-status-monitor.ts"), "utf8"),
			helperSource,
		);
		assert.match(
			readFileSync(join(targetExtensionsDir, "starship-statusline.ts"), "utf8"),
			/from "\.\/lib\/git-status-monitor\.ts"/,
		);
		assert.equal(readFileSync(join(targetExtensionsDir, "local-custom.ts"), "utf8"), customExtension);
		assert.equal(readFileSync(join(targetDir, "auth.json"), "utf8"), authState);

		const discovered = await assertAllDiscoveredExportFactories(targetExtensionsDir);
		assert.equal(discovered.includes(join(targetExtensionsDir, "local-custom.ts")), true);

		// A second operation with no remaining file gives the same result.
		runInstaller(homeDir, targetDir);
		assert.equal(existsSync(join(targetExtensionsDir, "git-status-monitor.ts")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("install.sh removes a symlink at extensions/git-status-monitor.ts", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-install-symlink-"));
	try {
		const homeDir = join(root, "home");
		const targetDir = join(homeDir, ".pi", "agent");
		const targetExtensionsDir = join(targetDir, "extensions");
		mkdirSync(targetExtensionsDir, { recursive: true });
		symlinkSync("missing-target.ts", join(targetExtensionsDir, "git-status-monitor.ts"));

		runInstaller(homeDir, targetDir);

		assert.throws(() => lstatSync(join(targetExtensionsDir, "git-status-monitor.ts")), {
			code: "ENOENT",
		});
		assert.equal(existsSync(join(targetExtensionsDir, "lib", "git-status-monitor.ts")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("install.sh installs repository configuration into a new PI_AGENT_HOME", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-install-fresh-"));
	try {
		const homeDir = join(root, "home");
		const targetDir = join(root, "fresh-agent");
		mkdirSync(homeDir, { recursive: true });

		runInstaller(homeDir, targetDir);

		assert.equal(existsSync(join(targetDir, "settings.json")), true);
		assert.equal(existsSync(join(targetDir, "keybindings.json")), true);
		assert.equal(existsSync(join(targetDir, "extensions", "lib", "git-status-monitor.ts")), true);
		assert.equal(existsSync(join(targetDir, "extensions", "git-status-monitor.ts")), false);
		assert.equal(existsSync(join(targetDir, "prompts", "review.md")), true);
		assert.equal(existsSync(join(targetDir, "themes", "catppuccin-mocha.json")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
