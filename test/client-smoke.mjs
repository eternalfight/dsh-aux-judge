// 烟测：在 Node 里模拟 DSH 的 __ModuleLoader__ 与 require("react")，
// 只验证 bundle 形状、apply 不抛错、三个 slot 都注册上了。不渲染组件。
import { fileURLToPath, pathToFileURL } from "node:url";

const ENTRY = process.env.DSH_AUX_JUDGE_CLIENT ?? fileURLToPath(new URL("../lib/client.js", import.meta.url));

let captured = null;
globalThis.window = {
	__ModuleLoader__: {
		load(def) {
			captured = def;
		},
	},
};

const ReactStub = {
	createElement() {
		return { __el: true };
	},
	useState(initial) {
		return [typeof initial === "function" ? initial() : initial, function () {}];
	},
	useEffect() {},
	useRef(value) {
		return { current: value };
	},
	useMemo(fn) {
		return fn();
	},
	useCallback(fn) {
		return fn;
	},
};

const requireStub = function (id) {
	if (id === "react") return ReactStub;
	throw new Error("unexpected require: " + id);
};

await import(pathToFileURL(ENTRY).href);

if (!captured) throw new Error("bundle 没有调用 __ModuleLoader__.load");
if (captured.id !== "dsh-aux-judge") throw new Error("bundle id 不对: " + captured.id);

const moduleExports = captured.factory(requireStub);
const slots = [];
const locales = [];
const tabs = [];

const ctx = {
	inject(deps, fn) {
		const scope = {
			effect(inner) {
				inner();
				return () => {};
			},
			slots: {
				inject(name, factory) {
					factory();
					return () => {};
				},
				register(def, component) {
					slots.push({ name: def.name, id: def.id ?? def.key, component });
					return () => {};
				},
			},
			sidebarRightTabs: {
				register(def) {
					tabs.push({ id: def.id, kind: def.kind, guide: def.guide?.length ?? 0 });
					return () => {};
				},
			},
		};
		fn(scope);
	},
	effect(inner) {
		inner();
		return () => {};
	},
	locale: {
		register(ns, dicts) {
			locales.push({ ns, zh: Object.keys(dicts.zh || {}).length, en: Object.keys(dicts.en || {}).length });
			return () => {};
		},
		bind(ns) {
			return function (key) {
				const zh = { "settings.title": "辅助裁决", "tab.title": "辅助裁决", "tab.guide": "用另一个模型复核 lead 的决定" };
				return zh[key];
			};
		},
	},
	slots: {
		inject(name, factory) {
			factory();
			return () => {};
		},
		register(def, component) {
			slots.push({ name: def.name, id: def.id ?? def.key, component });
			return () => {};
		},
	},
};

moduleExports.apply(ctx);

console.log(
	JSON.stringify(
		{
			bundleId: captured.id,
			exports: Object.keys(moduleExports),
			injectExport: moduleExports.inject,
			locales,
			slots: slots.map((row) => ({ name: row.name, id: row.id, component: typeof row.component })),
			tabs,
		},
		null,
		2,
	),
);

const expect = (cond, message) => {
	if (!cond) throw new Error("FAILED: " + message);
};
expect(moduleExports.apply instanceof Function, "apply 是函数");
expect(slots.some((row) => row.name === "settings.section"), "settings.section 已注册");
expect(slots.some((row) => row.name === "sidebar.right.pane.tab"), "sidebar.right.pane.tab 已注册");
expect(slots.some((row) => row.name === "sidebar.right.pane.tab.title"), "tab.title 已注册");
expect(tabs.length === 1 && tabs[0].guide === 1, "右侧栏 tab 注册带 guide");
expect(slots.every((row) => typeof row.component === "function"), "每个 slot 都拿到组件");
console.log("client smoke ok");