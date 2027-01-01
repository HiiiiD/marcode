const esbuild = require("esbuild");
const { execFile } = require("child_process");
const path = require("path");

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * Rebuilds a webview's CSS after every build of that webview.
 *
 * Tailwind scans the .tsx sources for class names, so the CSS is only correct
 * once the sources it scans are current. Running it here rather than as a
 * separate watcher keeps one process and one set of completion markers — the
 * Tailwind CLI's own watch mode prints no per-rebuild marker, so a VS Code
 * background task cannot tell when it has finished.
 *
 * @returns {import('esbuild').Plugin}
 */
const tailwindPlugin = (input, output) => ({
	name: `tailwind:${output}`,

	setup(build) {
		// Resolve the CLI's JS entry rather than the node_modules/.bin shim:
		// on Windows the shim is a .cmd, and Node refuses to spawn .cmd without
		// a shell (spawn EINVAL). Running it under process.execPath is both
		// cross-platform and shell-free.
		const cliDir = path.dirname(require.resolve('@tailwindcss/cli/package.json'));
		const cli = path.join(cliDir, require('@tailwindcss/cli/package.json').bin.tailwindcss);
		const args = [cli, '-i', input, '-o', output];
		if (production) {
			args.push('--minify');
		}

		build.onEnd(() => new Promise((resolve) => {
			execFile(process.execPath, args, { cwd: __dirname }, (err, _stdout, stderr) => {
				if (err) {
					console.error(`✘ [ERROR] tailwind: ${stderr || err.message}`);
				}
				resolve();
			});
		}));
	},
});

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

async function main() {
	// jsonc-parser's `main` is a UMD build whose relative require()s esbuild cannot follow; its ESM build bundles.
	const hostAlias = {
		'@': require('path').resolve(__dirname, 'src/webview'),
		'jsonc-parser': require('path').resolve(__dirname, 'node_modules/jsonc-parser/lib/esm/main.js'),
	};

	const common = {
		bundle: true,
		// Where a sandbox downloads this very version; only publish.yml sets it.
		define: { 'process.env.MARCODE_RELEASE_URL': JSON.stringify(process.env.MARCODE_RELEASE_URL || '') },
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		logLevel: 'silent',
		plugins: [esbuildProblemMatcherPlugin],
	};

	const hostCtx = await esbuild.context({
		...common,
		entryPoints: ['src/extension.ts'],
		format: 'cjs',
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode', '@anthropic-ai/claude-agent-sdk', 'bun:sqlite'],
		alias: hostAlias,
	});

	// The detached daemon the extension spawns with ELECTRON_RUN_AS_NODE; no vscode import is reachable from it.
	const daemonCtx = await esbuild.context({
		...common,
		entryPoints: ['src/daemon/daemon-main.ts'],
		format: 'cjs',
		platform: 'node',
		outfile: 'dist/daemon.js',
		external: ['@anthropic-ai/claude-agent-sdk', 'bun:sqlite'],
		alias: hostAlias,
	});

	// The self-hosted sync server: plain Node (and the Docker image) runs it with no TUI or host graph.
	const syncServerCtx = await esbuild.context({
		...common,
		entryPoints: ['src/sync-server/main.ts'],
		format: 'cjs',
		platform: 'node',
		outfile: 'dist/sync-server.js',
		external: ['bun:sqlite'],
	});

	const webviewCtx = await esbuild.context({
		...common,
		entryPoints: ['src/webview/main.tsx'],
		format: 'iife',
		platform: 'browser',
		outfile: 'dist/webview.js',
		loader: { '.tsx': 'tsx', '.ts': 'ts' },
		alias: { '@': require('path').resolve(__dirname, 'src/webview') },
		// tailwindPlugin is registered first so its onEnd is awaited before the
		// problem matcher logs "[watch] build finished" — the CSS is on disk by
		// the time anything downstream treats the build as complete.
		plugins: [tailwindPlugin('src/webview/index.css', 'dist/webview.css'), ...common.plugins],
	});

	// The review tab. Same alias — `@/components/ui/*` and `@/lib/utils` are
	// shared between the two clients on purpose; only the store, the reducer
	// and the surface itself differ.
	const reviewCtx = await esbuild.context({
		...common,
		entryPoints: ['src/review/main.tsx'],
		format: 'iife',
		platform: 'browser',
		outfile: 'dist/review.js',
		loader: { '.tsx': 'tsx', '.ts': 'ts' },
		alias: { '@': require('path').resolve(__dirname, 'src/webview') },
		plugins: [tailwindPlugin('src/review/index.css', 'dist/review.css'), ...common.plugins],
	});

	// The fleet tab. Same alias as review — shared `@/components/ui/*` and
	// `@/lib/utils`, only the store, the reducer and the surface differ.
	const fleetCtx = await esbuild.context({
		...common,
		entryPoints: ['src/fleet/main.tsx'],
		format: 'iife',
		platform: 'browser',
		outfile: 'dist/fleet.js',
		loader: { '.tsx': 'tsx', '.ts': 'ts' },
		alias: { '@': require('path').resolve(__dirname, 'src/webview') },
		plugins: [tailwindPlugin('src/fleet/index.css', 'dist/fleet.css'), ...common.plugins],
	});

	// The history tab. Same alias as review and fleet.
	const historyCtx = await esbuild.context({
		...common,
		entryPoints: ['src/history/main.tsx'],
		format: 'iife',
		platform: 'browser',
		outfile: 'dist/history.js',
		loader: { '.tsx': 'tsx', '.ts': 'ts' },
		alias: { '@': require('path').resolve(__dirname, 'src/webview') },
		plugins: [tailwindPlugin('src/history/index.css', 'dist/history.css'), ...common.plugins],
	});

	const all = [hostCtx, daemonCtx, syncServerCtx, webviewCtx, reviewCtx, fleetCtx, historyCtx];
	if (watch) {
		await Promise.all(all.map((c) => c.watch()));
	} else {
		await Promise.all(all.map((c) => c.rebuild()));
		await Promise.all(all.map((c) => c.dispose()));
	}
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
