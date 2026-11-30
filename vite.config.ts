import path from "node:path";
import react from "@vitejs/plugin-react";
import electron from "vite-plugin-electron/simple";
import { defineConfig, lazyPlugins } from "vite-plus";

// One file configures the whole toolchain (https://viteplus.dev/config/): the Vite
// options first, then `test` (Vitest), `fmt` (Oxfmt) and `lint` (Oxlint and the type check).
export default defineConfig({
	// Vite's dependency cache defaults to `node_modules/.vite`, and in this repo every
	// worktree's `node_modules` is a symlink to the main checkout's — so the main repo
	// and every worktree share ONE cache directory. Running two dev servers at once
	// (routine here) then has them re-optimising into each other's cache: the second run
	// rewrites `deps/` while the first has already handed the browser URLs stamped with
	// the previous `?v=` token, so the renderer ends up holding two generations of the
	// same dependency at once — "Invalid hook call / more than one copy of React",
	// `useState` null, blank editor. Same symptom as the `dedupe` note below, different
	// cause: that one is about resolution, this one about a cache with several writers.
	// Keeping the cache beside the checkout that owns it (NOT under `node_modules`, which
	// is the symlink) makes concurrent servers independent.
	cacheDir: path.resolve(__dirname, ".vite-cache"),
	// Relative asset URLs: the packaged app loads `dist/index.html` from a `file://` path.
	base: "./",
	// `lazyPlugins` keeps `vp check`, `vp lint` and `vp fmt` from building plugins they never
	// run. Vitest gets none at all: it starts a Vite server of its own, and the Electron
	// plugin answers a server by building the main process and launching the app.
	plugins: lazyPlugins(() => {
		if (process.env.VITEST) return [];
		return [
			react(),
			electron({
				main: {
					entry: "electron/main.ts",
					async onstart({ startup }) {
						if (process.env.NO_ELECTRON) {
							console.log("NO_ELECTRON is set, skipping Electron startup.");
							return;
						}
						const env = { ...process.env };
						delete env.ELECTRON_RUN_AS_NODE;
						// Each checkout serves a different module graph on the same dev origin.
						// A cached HTML fallback at an import URL can otherwise abort the HUD
						// before React mounts, leaving only the window's dark backing visible.
						await startup([".", "--disable-http-cache"], { env });
					},
					vite: {
						build: {},
						// The main process runs code from `src/lib` too (the agent's tools, the MCP
						// server): it resolves `@/` as the renderer does, or every such import fails
						// the build.
						resolve: {
							alias: {
								"@": path.resolve(__dirname, "src"),
							},
						},
					},
				},
				preload: {
					input: path.join(__dirname, "electron/preload.ts"),
				},
				// No `renderer` option: it loads vite-plugin-electron-renderer, which lets a
				// renderer import `electron` and Node built-ins. Every window here runs with
				// `nodeIntegration: false` behind the preload bridge and imports neither, so the
				// plugin only added a JavaScript transform call for each module of the build.
			}),
		];
	}),
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "src"),
		},
		// This checkout is a git worktree nested under the main repo, and its
		// node_modules is incomplete (e.g. zustand is absent), so bare deps that
		// aren't present here resolve UP into the main repo's node_modules and drag
		// in a SECOND copy of React — "Invalid hook call / more than one copy of
		// React" → blank editor. Force every importer (app + hoisted deps like
		// zustand) onto this checkout's single React copy. Harmless in a normal
		// full install (already a single copy there); required to run from a worktree.
		dedupe: ["react", "react-dom", "react/jsx-runtime"],
	},
	server: {
		watch: {
			// Nested worktrees (`.claude/worktrees/**`) and delegate task checkouts
			// (`.cc-delegate/**`) each carry their own full copy of the repo, including
			// their own vite/tsconfig files. Without this, deleting/touching one (e.g.
			// `git worktree remove`) fires hundreds of change events across the main
			// dev server, forcing repeated full-reloads unrelated to any real source
			// change — observed as the running app going unresponsive/stale mid-session.
			//
			// `crates/thirdparty/**` is the vendored ffmpeg tree the Rust compositor
			// builds against (see crates/.cargo/config.toml). It is gitignored but still
			// watched: several thousand files, including a doc/ directory full of HTML,
			// whose extraction fires the same reload storm.
			ignored: ["**/.claude/worktrees/**", "**/.cc-delegate/**", "**/crates/thirdparty/**"],
		},
	},
	build: {
		target: "esnext",
		rolldownOptions: {
			output: {
				// The renderer ships without its `console.*` calls and `debugger` statements.
				// Oxc, Vite's default minifier, drops them natively.
				minify: { compress: { dropConsole: true, dropDebugger: true } },
				codeSplitting: {
					groups: [
						{ name: "react-vendor", test: /react-dom|\/react\// },
						{ name: "video-processing", test: /mediabunny|mp4box|fix-webm-duration/ },
					],
				},
			},
		},
		chunkSizeWarningLimit: 1000,
	},
	test: {
		globals: true,
		// `node`, not `jsdom`. Building a jsdom for every test file was the single
		// most expensive thing this suite did — 719s of cumulative environment setup
		// against 89s of actual test time — and only 37 of the 140 files need a DOM
		// at all. Those 37 opt back in with a `// @vitest-environment jsdom` docblock
		// on line 1, which is also the fix when a new test dies on `document is not
		// defined`. (`electron/media/audioPeaks.test.ts` already used the same
		// docblock the other way round, to escape the global jsdom; that one is now
		// redundant but harmless.)
		environment: "node",
		include: ["{src,electron,scripts}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
		// Vitest's 5s default is too tight here and produces red runs that mean nothing.
		// Measured: with the machine loaded, 11 tests fail and 9 of them are purely
		// "Test timed out in 5000ms" — ordinary component tests that pass in 200ms on an
		// idle box. A single jsdom file needs ~9.5s just to boot React, so 5s of budget
		// is not a signal about the test. Raising this costs nothing on a passing run:
		// the timeout only ever fires on a test that was going to fail anyway.
		testTimeout: 15_000,
		// Everything else that looks like a speedup here was measured and is NOT one.
		// Full suite, same machine, back to back: 175s with jsdom everywhere, 81s with
		// the split above.
		//   * `--no-isolate`      ~20% faster, but it fails tests. Sharing one module
		//                         registry per worker breaks `vi.mock`, and 29 test
		//                         files rely on it (`@/native/client` alone is mocked
		//                         in 10 of them, differently each time). Not worth
		//                         making the suite's main mocking tool unsound.
		//   * `deps.optimizer.web` slower, not faster.
		//   * `--pool=threads`    >5min, killed. jsdom in worker threads is pathological.
		//   * `--maxWorkers=16`   inside the run-to-run noise on an 8-core box, and a
		//                         number that would be wrong on any other machine.
		// What is left is import cost: a jsdom file is ~9.5s alone, of which ~6.7s is
		// pulling in React + testing-library and ~1.9s is the DOM itself.
	},
	fmt: {
		useTabs: true,
		printWidth: 100,
		// The key order of package.json is the one npm and electron-builder wrote.
		sortPackageJson: false,
		// Biome's import order: Node built-ins, packages, the `@/` alias, then relative
		// paths, sorted inside each block that blank lines mark off.
		sortImports: {
			groups: ["builtin", "external", "internal", "parent", ["sibling", "index"]],
			internalPattern: ["@/"],
			newlinesBetween: false,
			partitionByNewline: true,
		},
		// Oxfmt also formats Markdown, CSS, HTML, YAML and TOML. They are left out so the
		// formatter covers what it always has here: JavaScript, TypeScript and JSON.
		ignorePatterns: [
			"**/*.md",
			"**/*.css",
			"**/*.html",
			"**/*.yml",
			"**/*.yaml",
			"**/*.toml",
			"**/*.json5",
			"design/**",
			"public/mediapipe/**",
		],
	},
	lint: {
		plugins: ["typescript", "react"],
		// The rules are listed one by one, as they were under Biome: no category is on.
		categories: { correctness: "off" },
		options: {
			// Both are needed for `vp check` and `vp lint` to run the type check (tsrs).
			typeAware: true,
			typeCheck: true,
		},
		env: { builtin: true, browser: true, node: true },
		ignorePatterns: ["design/**", "public/mediapipe/**"],
		jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
		rules: {
			// Keeps `vite` and `vitest` imports from coming back: both resolve through Vite+.
			"vite-plus/prefer-vite-plus-imports": "error",

			"constructor-super": "error",
			"for-direction": "error",
			"getter-return": "error",
			"no-array-constructor": "error",
			"no-async-promise-executor": "error",
			"no-case-declarations": "error",
			"no-class-assign": "error",
			"no-compare-neg-zero": "error",
			"no-cond-assign": "error",
			"no-const-assign": "error",
			"no-constant-condition": "error",
			"no-control-regex": "error",
			"no-debugger": "error",
			"no-dupe-class-members": "error",
			"no-dupe-else-if": "error",
			"no-dupe-keys": "error",
			"no-duplicate-case": "error",
			"no-empty": "warn",
			"no-empty-character-class": "error",
			"no-empty-function": "warn",
			"no-empty-pattern": "error",
			"no-ex-assign": "error",
			"no-extra-boolean-cast": "error",
			"no-fallthrough": "error",
			"no-func-assign": "error",
			"no-global-assign": "error",
			"no-import-assign": "error",
			"no-inner-declarations": "error",
			"no-irregular-whitespace": ["error", { skipComments: true }],
			"no-loss-of-precision": "error",
			"no-misleading-character-class": "error",
			"no-nonoctal-decimal-escape": "error",
			"no-obj-calls": "error",
			"no-prototype-builtins": "error",
			"no-redeclare": "error",
			"no-regex-spaces": "error",
			"no-self-assign": "error",
			"no-setter-return": "error",
			"no-shadow-restricted-names": "error",
			"no-sparse-arrays": "error",
			"no-this-before-super": "error",
			"no-undef": "error",
			"no-unreachable": "error",
			"no-unsafe-finally": "error",
			"no-unsafe-negation": "error",
			"no-unsafe-optional-chaining": "error",
			"no-unused-labels": "error",
			"no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }],
			"no-useless-backreference": "error",
			"no-useless-catch": "error",
			"no-useless-escape": "error",
			"no-with": "error",
			"require-yield": "error",
			"use-isnan": "error",
			"valid-typeof": "error",

			"react/exhaustive-deps": "warn",
			"react/rules-of-hooks": "error",

			"typescript/ban-ts-comment": [
				"error",
				{ "ts-ignore": true, "ts-expect-error": false, "ts-nocheck": false },
			],
			"typescript/no-empty-object-type": "error",
			"typescript/no-explicit-any": "warn",
			"typescript/no-extra-non-null-assertion": "error",
			"typescript/no-misused-new": "error",
			"typescript/no-non-null-asserted-optional-chain": "error",
			"typescript/no-this-alias": "error",
			"typescript/no-unnecessary-type-constraint": "error",
			"typescript/no-unsafe-declaration-merging": "error",
			"typescript/no-unsafe-function-type": "error",
			"typescript/no-wrapper-object-types": "error",
			"typescript/prefer-as-const": "error",
		},
		overrides: [
			{
				// TypeScript files: what the compiler already reports is left to it.
				files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
				rules: {
					"constructor-super": "off",
					"getter-return": "off",
					"no-const-assign": "off",
					"no-dupe-class-members": "off",
					"no-dupe-keys": "off",
					"no-func-assign": "off",
					"no-import-assign": "off",
					"no-obj-calls": "off",
					"no-redeclare": "off",
					"no-setter-return": "off",
					"no-this-before-super": "off",
					"no-undef": "off",
					"no-unreachable": "off",
					"no-unsafe-negation": "off",
					"no-var": "error",
					"prefer-const": ["error", { destructuring: "all" }],
					"prefer-rest-params": "error",
				},
			},
		],
	},
});
