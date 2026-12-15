// 烟测：用假 ctx / 假 llm / 假 req-res 走一遍宿主半边的注册与六个路由。
// 只验证「不抛错 + 契约形状」，不接触真实模型。跑完自行清理临时配置。
import { existsSync, mkdirSync, mkdtempSync, readFileSync as readPkg, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 测源码本身，不测 vendor 副本：否则改完源码跑烟测会静默测到旧代码。
// 用文件系统路径（后面的「模拟重启」还要拼 ?reload=1 走 pathToFileURL）。
const ENTRY = fileURLToPath(new URL("../lib/index.js", import.meta.url));

// 关键：烟测绝不能用真实数据目录 —— 它会 POST /config 把配置复位，
// 那会把用户选好的模型清掉（"重启后模型没记住"就是这么来的）。
const DATA = mkdtempSync(join(tmpdir(), "aux-judge-smoke-"));
// 版本号只从 package.json 读，免得每次升版都要改测试。
const PKG_VERSION = JSON.parse(readPkg(new URL("../package.json", import.meta.url), "utf8")).version;
process.env.DSH_AUX_JUDGE_DATA_DIR = DATA;

// 只读取证的夹具：工作目录里放一个能读的文件，一个不该读的 .env，根目录外再放一个。
// 插件只认会话工作目录内的路径，且 .env / 密钥类一律不读。
const WORKSPACE = join(DATA, "workspace");
mkdirSync(WORKSPACE, { recursive: true });
writeFileSync(join(WORKSPACE, "sample.js"), "// AUX_JUDGE_FIXTURE_MARKER\nexport const x = 1;\n", "utf8");
writeFileSync(join(WORKSPACE, ".env"), "AUX_JUDGE_TOPSECRET=1\n", "utf8");
writeFileSync(join(DATA, "outside.txt"), "AUX_JUDGE_OUTSIDE_MARKER\n", "utf8");
// 软链越界：工作目录里放一个指向外面的软链，路径字面上在目录内，真实目标在目录外。
writeFileSync(join(DATA, "junction-secret.txt"), "AUX_JUDGE_LINKED_MARKER\n", "utf8");
let linkMade = false;
try {
	// 目录 junction 不需要管理员权限，也不需要开发者模式；文件软链在 Windows 上默认会失败。
	symlinkSync(DATA, join(WORKSPACE, "dirlink"), "junction");
	linkMade = true;
} catch {
	/* 建不出来就只记 linkMade=false，不影响其它断言 */
}

const calls = { events: [], routes: [], tools: [], effectErrors: [], injectErrors: [] };
const prompts = [];
const handlers = new Map();
const eventHandlers = new Map();

// 第一通回复只给「申请读文件」，验证 批准 → 自动重评 的整条链路。
let fakeCalls = 0;
const fakeLlm = {
	async listProviders() {
		return [{ id: "demo", name: "Demo Provider" }];
	},
	async listModels(provider) {
		if (provider !== "demo") return [];
		return [{ id: "demo-model", name: "Demo Model", description: "test" }];
	},
	async resolveModelInfo() {
		return {
			name: "Demo Model",
			reasoning: { efforts: [{ id: "high", name: "High" }, { id: "low", name: "Low" }], defaultEffort: "high" },
			context: { contextWindow: 128000 },
		};
	},
	async *stream(options) {
		// content 是内容块数组（宿主契约）；这里也顺带守住"传字符串"这个曾经的 bug。
		const content = options?.messages?.[0]?.content;
		if (typeof content === "string") throw new Error("content 必须是内容块数组，不能是字符串");
		const text = Array.isArray(content) ? content.filter((b) => b && b.type === "text").map((b) => b.text).join("") : "";
		prompts.push(text);
		yield { type: "reasoning-delta", text: "thinking..." };
		fakeCalls += 1;
		const body = fakeCalls === 1
			? '{"verdict":"pause","confidence":0.5,"summary":"需要看工作目录外的文件才能下结论","readRequests":["../outside.txt"],"risks":[],"flaws":[],"omissions":[],"revision":[],"missingInfo":["外部文件内容"],"basisComplete":false}'
			: '{"verdict":"pause","confidence":0.72,"summary":"先补验证再删","risks":[{"point":"不可回滚","why":"删了就没了","severity":"high"}],"changes":["先备份"],"missing":["是否还有别的配置依赖它"],"basisComplete":false}';
		yield { type: "text-delta", text: body };
		yield { type: "finish" };
	},
};

// 假 sessions 服务：模拟"插件启动前就已经存在的整段会话历史"
const liveHistory = [];
liveHistory.push({ role: "system", content: [{ type: "text", text: "system prompt（会被过滤）" }] });
liveHistory.push({ role: "user", content: [{ type: "text", text: "最初的要求：把辅助裁决插件做出来，能选模型和思考强度。" }] });
for (let i = 0; i < 40; i += 1) {
	liveHistory.push({ role: i % 2 === 0 ? "assistant" : "user", content: [{ type: "text", text: `中间第 ${i} 条：${"内容".repeat(1200)}` }] });
}
liveHistory.push({ role: "assistant", content: [{ type: "text", text: "最后一轮的决定：直接删掉旧配置目录，不做备份。" }] });
liveHistory.push({ role: "tool", content: [{ type: "text", text: "工具输出（会被过滤）" }] });
const fakeSessions = {
	get(id) {
		// header.cwd 是"只读文件"的根：只有它下面的文件才允许读。
		if (id !== "live-session") return { deriveMessages: () => [], header: { cwd: WORKSPACE } };
		return { deriveMessages: () => liveHistory, header: { cwd: WORKSPACE } };
	},
};

// 假 systemPrompt：捕获插件注册的注入面，好断言"评审真的会被注入"
const captured = [];
// 返工：插件通过 agents 的 followup() 真的排了一条新回合，这里把消息攒下来
const followups = [];
// 自动复核有个 30 秒的最小间隔（配置下限就是 30）。测试里不想真等，就把本进程的时钟拨快，
// 生产代码一行不改。
let clockSkew = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockSkew;
const fakeSystemPrompt = {
	context(def) {
		captured.push(def);
		return () => {};
	},
	section(def) {
		captured.push(def);
		return () => {};
	},
	getSectionOrder() {
		return 10;
	},
};


// 假 agents：C 方案要靠它拿到"这个会话的实时 agent"，再 followup 排一条新回合
const fakeAgent = {
	session: { id: "smoke-session" },
	followup(options) {
		followups.push(options);
		return Promise.resolve();
	},
};
const fakeAgents = {
	list() {
		return [{ agent: fakeAgent }];
	},
	get(id) {
		return id === "smoke-session" ? fakeAgent : undefined;
	},
};

const ctx = {
	get(name) {
		if (name === "llm") return fakeLlm;
		if (name === "systemPrompt") return fakeSystemPrompt;
		if (name === "sessions") return fakeSessions;
		if (name === "agents") return fakeAgents;
		return undefined;
	},
	on(event, fn) {
		calls.events.push(event);
		eventHandlers.set(event, fn);
		try {
			fn();
		} catch (error) {
			calls.effectErrors.push("on:" + String(error));
		}
		return () => {};
	},
	effect(fn) {
		try {
			fn();
		} catch (error) {
			calls.effectErrors.push(String(error));
		}
		return () => {};
	},
	inject(deps, fn) {
		const scope = {
			effect(inner) {
				inner();
				return () => {};
			},
			webServer: {
				register(def) {
					calls.routes.push(def.path);
					handlers.set(def.path, def.handler);
					return () => {};
				},
			},
			tools: {
				register(def) {
					calls.tools.push(def.name);
					handlers.set("tool:" + def.name, def);
					return () => {};
				},
			},
		};
		try {
			fn(scope);
		} catch (error) {
			calls.injectErrors.push(String(error));
		}
	},
};

function makeReq(method, url, body) {
	const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
	return {
		method,
		url,
		headers: body === undefined ? {} : { "content-type": "application/json" },
		on() {},
		async *[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk;
		},
	};
}

function call(path, method, url, body) {
	const handler = handlers.get(path);
	if (!handler) return Promise.resolve({ statusCode: 0, body: "handler missing" });
	return new Promise((resolve) => {
		const res = {
			statusCode: 0,
			headers: {},
			setHeader(key, value) {
				this.headers[key] = value;
			},
			end(payload) {
				resolve({ statusCode: this.statusCode, raw: payload ?? "", headers: this.headers });
			},
			write() {},
		};
		try {
			const result = handler(makeReq(method, url, body), res);
			if (result && typeof result.then === "function") result.catch((error) => resolve({ statusCode: 0, raw: String(error) }));
		} catch (error) {
			resolve({ statusCode: 0, raw: String(error) });
		}
	});
}

const existedBefore = existsSync(DATA);
const mod = await import(pathToFileURL(ENTRY).href);
mod.apply(ctx);

const report = { events: calls.events, routes: calls.routes, tools: calls.tools, effectErrors: calls.effectErrors, injectErrors: calls.injectErrors };

// 0.4.2 起开关按会话走，默认关。测试里先把用到的会话打开。
const flagResults = [];
for (const id of ["smoke-session", "live-session"]) {
	const posted = await call("/dsh-aux-judge/session", "POST", "/dsh-aux-judge/session", { sessionId: id, enabled: true });
	flagResults.push({ id, status: posted.statusCode, enabled: JSON.parse(posted.raw).enabled === true });
}
const flagRead = await call("/dsh-aux-judge/session", "GET", "/dsh-aux-judge/session?sessionId=smoke-session");
const flagOther = await call("/dsh-aux-judge/session", "GET", "/dsh-aux-judge/session?sessionId=never-enabled");
const flagBlocked = await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "never-enabled" });
report.sessionFlag = {
	writes: flagResults,
	read: { status: flagRead.statusCode, enabled: JSON.parse(flagRead.raw).enabled === true },
	other: { enabled: JSON.parse(flagOther.raw).enabled === true },
	blocked: { status: flagBlocked.statusCode, code: JSON.parse(flagBlocked.raw).code ?? "" },
};

const status0 = await call("/dsh-aux-judge/status", "GET", "/dsh-aux-judge/status");
const status0Body = JSON.parse(status0.raw);
report.statusRoute = { status: status0.statusCode, requests: status0Body.metrics?.requests ?? 0, running: status0Body.running };

const catalog = await call("/dsh-aux-judge/catalog", "GET", "/dsh-aux-judge/catalog");
report.catalog = { status: catalog.statusCode, hasProviders: /"demo"/.test(catalog.raw) };

const efforts = await call("/dsh-aux-judge/efforts", "GET", "/dsh-aux-judge/efforts?provider=demo&model=demo-model");
report.efforts = { status: efforts.statusCode, efforts: JSON.parse(efforts.raw).efforts.length };

const configGet = await call("/dsh-aux-judge/config", "GET", "/dsh-aux-judge/config");
report.configGet = { status: configGet.statusCode, provider: JSON.parse(configGet.raw).provider };

const configPost = await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", { provider: "demo", model: "demo-model", effort: "high" });
report.configPost = { status: configPost.statusCode, provider: JSON.parse(configPost.raw).provider, effort: JSON.parse(configPost.raw).effort };

const review = await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", {
	decision: "删掉 config.json 再重建",
	basis: "用户说随便",
	stakes: "高",
	sessionId: "smoke-session",
});
const reviewBody = JSON.parse(review.raw);
report.review = { status: review.statusCode, verdict: reviewBody.review?.verdict, risks: reviewBody.review?.risks?.length, missing: reviewBody.review?.missing?.length };

const history = await call("/dsh-aux-judge/reviews", "GET", "/dsh-aux-judge/reviews?limit=5&sessionId=smoke-session");
report.history = { status: history.statusCode, count: JSON.parse(history.raw).reviews.length };

const tool = handlers.get("tool:aux_judge");
const toolResult = await tool.execute({ decision: "把 lib 重写一遍", basis: "凭感觉", stakes: "中" }, { sessionId: "smoke-session", signal: undefined });
report.tool = { verdict: toolResult.verdict, rendered: tool.render({}, toolResult)[0].text.slice(0, 40) };
report.toolPresent = typeof tool.presentCall === "function";

const historyTool = handlers.get("tool:aux_judge_history");
const toolOff = await tool.execute({ decision: "探针" }, { sessionId: "never-enabled", signal: undefined });
report.sessionFlag.toolBlocked = toolOff.skipped ?? null;
const listed = await historyTool.execute({ limit: 5 }, { sessionId: "smoke-session" });
report.historyTool = {
	scope: listed.scope,
	count: listed.count,
	rendered: historyTool.render({}, listed)[0].text.split("\n")[0],
};

// ── 会话内读取：喂两条真实形状的事件，再让 /review 不带 decision 自己取内容 ──
const emit = eventHandlers.get("session/event");
const session = { id: "smoke-session", header: {} };
emit(session, {
	type: "user/message",
	data: { source: { kind: "user" }, content: [{ type: "text", text: "把 plugins-data 下的 config.json 直接删了重建" }] },
});
emit(session, {
	type: "assistant/message",
	data: { message: { content: [{ type: "text", text: "已先备份，再删掉 config.json 并重建，四条路由实测通过。" }] } },
});
// 工具流水：辅助模型必须能看到 lead 真的跑了什么、改了什么（这也是它以前只会空谈的原因）
emit(session, {
	type: "tool/call",
	data: { turn: 1, step: 1, callId: "call-1", name: "ops_bash", arguments: JSON.stringify({ command: "node --check lib/index.js" }) },
});
emit(session, {
	type: "tool/result",
	data: { turn: 1, step: 1, message: { toolCallId: "call-1", isError: false, content: [{ type: "text", text: "exit 0" }] } },
});
emit(session, {
	type: "tool/call",
	data: { turn: 1, step: 1, callId: "call-2", name: "edit", arguments: JSON.stringify({ file_path: "lib/index.js" }) },
});
emit(session, {
	type: "tool/result",
	data: { turn: 1, step: 1, message: { toolCallId: "call-2", isError: true, content: [{ type: "text", text: "anchor not found" }] } },
});
// 只读取证：动过的文件会被读一点；.env 与工作目录外的路径必须读不到
emit(session, {
	type: "tool/call",
	data: { turn: 1, step: 1, callId: "call-3", name: "read", arguments: JSON.stringify({ file_path: "sample.js" }) },
});
emit(session, {
	type: "tool/call",
	data: { turn: 1, step: 1, callId: "call-4", name: "read", arguments: JSON.stringify({ file_path: ".env" }) },
});
emit(session, {
	type: "tool/call",
	data: { turn: 1, step: 1, callId: "call-5", name: "read", arguments: JSON.stringify({ file_path: "../outside.txt" }) },
});
emit(session, {
	type: "tool/call",
	data: { turn: 1, step: 1, callId: "call-6", name: "read", arguments: JSON.stringify({ file_path: "dirlink/junction-secret.txt" }) },
});

const status1 = await call("/dsh-aux-judge/status", "GET", "/dsh-aux-judge/status");
const status1Body = JSON.parse(status1.raw);
report.statusAfter = {
	requests: status1Body.metrics?.requests ?? 0,
	failures: status1Body.metrics?.failures ?? 0,
	lastKind: status1Body.metrics?.last?.kind ?? "",
	lastVerdict: status1Body.metrics?.last?.verdict ?? "",
};

const transcript = await call("/dsh-aux-judge/transcript", "GET", "/dsh-aux-judge/transcript?sessionId=smoke-session");
const transcriptBody = JSON.parse(transcript.raw);
report.transcript = { status: transcript.statusCode, lines: transcriptBody.lines, ready: transcriptBody.ready };

const transcriptAny = await call("/dsh-aux-judge/transcript", "GET", "/dsh-aux-judge/transcript");
report.transcriptNoSession = { status: transcriptAny.statusCode, lines: JSON.parse(transcriptAny.raw).lines, ready: JSON.parse(transcriptAny.raw).ready };

const autoReview = await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "smoke-session" });
const autoBody = JSON.parse(autoReview.raw);
report.reviewFromTranscript = { status: autoReview.statusCode, verdict: autoBody.review?.verdict, auto: autoBody.review?.auto, decision: String(autoBody.review?.decision ?? "").slice(0, 12) };
const activityPrompt = prompts[prompts.length - 1] ?? "";
report.activity = {
	labeledCommand: /跑命令/.test(activityPrompt),
	labeledEdit: /改文件/.test(activityPrompt),
	markedFailed: /失败/.test(activityPrompt),
	hasCommandText: /node --check/.test(activityPrompt),
	hasFilePath: /lib\/index\.js/.test(activityPrompt),
};
report.files = {
	loaded: /AUX_JUDGE_FIXTURE_MARKER/.test(activityPrompt),
	hasSection: /文件片段（只读/.test(activityPrompt),
	envBlocked: !/AUX_JUDGE_TOPSECRET/.test(activityPrompt),
	outsideBlocked: !/AUX_JUDGE_OUTSIDE_MARKER/.test(activityPrompt),
	linkBlocked: !/AUX_JUDGE_LINKED_MARKER/.test(activityPrompt),
	linkMade,
};

// ── 申请读文件：第一通复核申请目录外文件 → 面板批准 → 自动重评，批准名单记住路径 ──
const askView = await call("/dsh-aux-judge/ask", "GET", "/dsh-aux-judge/ask?sessionId=smoke-session");
const askBody = JSON.parse(askView.raw);
report.ask = {
	status: askView.statusCode,
	has: Boolean(askBody.ask),
	count: (askBody.ask && askBody.ask.paths ? askBody.ask.paths.length : 0),
	outside: Boolean(askBody.ask && (askBody.ask.paths || []).some((p) => /outside\.txt$/i.test(p))),
};
const askApprove = await call("/dsh-aux-judge/ask", "POST", "/dsh-aux-judge/ask", {
	sessionId: "smoke-session",
	id: askBody.ask ? askBody.ask.id : "",
	approve: true,
});
report.askApprove = { status: askApprove.statusCode, rerun: JSON.parse(askApprove.raw).rerun === true };
await new Promise((resolve) => setTimeout(resolve, 150));
const afterAsk = prompts[prompts.length - 1] ?? "";
report.askFollowup = { outsideLoaded: /AUX_JUDGE_OUTSIDE_MARKER/.test(afterAsk) };
// 批准名单落盘：再复核一次，不用再申请就能直接读到目录外文件
await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "smoke-session" });
const rerunPrompt = prompts[prompts.length - 1] ?? "";
report.askReused = { outsideLoaded: /AUX_JUDGE_OUTSIDE_MARKER/.test(rerunPrompt) };

// 明确给了不存在的会话：不能串到别的会话，409 no-transcript
const missing = await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "no-such-session" });
report.reviewNoTranscript = { status: missing.statusCode, code: JSON.parse(missing.raw).code };

// live session：整段历史（插件启动前的也算），并压进预算
const liveView = await call("/dsh-aux-judge/transcript", "GET", "/dsh-aux-judge/transcript?sessionId=live-session");
const liveBody = JSON.parse(liveView.raw);
report.transcriptLive = {
	status: liveView.statusCode,
	lines: liveBody.lines,
	ready: liveBody.ready,
	source: liveBody.source,
};

const liveReview = await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "live-session" });
const liveReviewBody = JSON.parse(liveReview.raw).review ?? {};
const livePrompt = prompts[prompts.length - 1] ?? "";
report.reviewLive = {
	status: liveReview.statusCode,
	decision: String(liveReviewBody.decision ?? "").slice(0, 14),
	// 真正发给模型的那段：必须同时有"最初的要求"和"省略"提示 → 整会话读到了，预算也生效
	promptHasFirstAsk: /用户最初的要求/.test(livePrompt),
	promptHasOmit: /中间省略了/.test(livePrompt),
	promptChars: livePrompt.length,
};

// 完全没给 sessionId：直接说"读不到当前会话"，不许退回最近活跃的那个
const anonymous = await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", {});
report.reviewNoSession = { status: anonymous.statusCode, code: JSON.parse(anonymous.raw).code };

// 自动复核：打开开关 → 喂一个 turn/end → 等后台那一次跑完 → 历史里应有 auto 记录
configPost.auto = true;
await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", { provider: "demo", model: "demo-model", effort: "high", autoReview: true });
clockSkew += 60000;
emit(session, { type: "turn/end", data: { reason: { kind: "finished" } } });
await new Promise((resolve) => setTimeout(resolve, 120));
const afterAuto = await call("/dsh-aux-judge/reviews", "GET", "/dsh-aux-judge/reviews?limit=20&sessionId=smoke-session");
const autoRows = JSON.parse(afterAuto.raw).reviews.filter((row) => row.auto === true);
report.autoReview = { count: autoRows.length, verdict: autoRows[0]?.verdict ?? null };

// ── 自动注入：评审要自己出现在下一轮上下文里，lead 不用主动去取 ──
const provider = captured.find((def) => def.name === "dsh-aux-judge/review" && typeof def.text === "function");
const probe = { agent: { session: { id: "smoke-session" } } };
const injectedNow = provider ? provider.text(probe) : "";
report.injection = {
	registered: Boolean(provider),
	hasHeader: /辅助模型评审 · 自动注入/.test(injectedNow),
	hasVerdict: /【辅助裁决/.test(injectedNow),
	chars: injectedNow.length,
};
// 下一轮还在（每轮结束后产生 → 下一轮生效）
emit(session, { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "继续" }] } });
report.injectionNextTurn = provider ? provider.text(probe).length > 0 : false;
// 再往后就自动消失，不留旧账
emit(session, { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "再继续" }] } });
report.injectionExpired = provider ? provider.text(probe) === "" : false;
// 组装上下文里没有会话身份：宁可这条不注入，也不能拿"最近活跃的会话"顶替
report.injectionNoSession = provider ? provider.text({}) === "" : false;
// 开关关掉：一个字都不注入
await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", { provider: "demo", model: "demo-model", effort: "high", autoReview: true, injectReview: false });
report.injectionOff = provider ? provider.text(probe) === "" : false;
const dbg = await call("/dsh-aux-judge/debug", "GET", "/dsh-aux-judge/debug");
report.debug = { status: dbg.statusCode, logs: JSON.parse(dbg.raw).log?.length ?? 0, injected: JSON.parse(dbg.raw).log?.some((row) => row.injected === true) ?? false };

// ── C 方案：复核发现问题 → 单开一次请求让 lead 返工 ──
// 先把间隔清零，否则上一段的自动复核还在 45 秒冷却里，新的 turn/end 会被跳过
await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", {
	provider: "demo",
	model: "demo-model",
	effort: "high",
	autoReview: true,
	autoMinSeconds: 0,
	injectReview: false,
	reworkOnIssue: true,
});
const reworkStart = followups.length;
clockSkew += 60000;
emit(session, { type: "turn/end", data: { reason: { kind: "finished" } } });
await new Promise((resolve) => setTimeout(resolve, 250));
// 每轮的自动复核只是背景意见：绝不允许因此返工
report.reworkAuto = { added: followups.length - reworkStart };
// 阶段性完工复核才允许返工
await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "smoke-session", milestone: true });
await new Promise((resolve) => setTimeout(resolve, 100));
const reworkText = followups.length > reworkStart ? String(followups[followups.length - 1].content[0].text) : "";
report.rework = {
	followups: followups.length - reworkStart,
	hasHeader: /辅助模型复核 · 请你返工/.test(reworkText),
	hasVerdict: /【辅助裁决/.test(reworkText),
	noUserWords: /不是用户说的话/.test(reworkText),
	source: followups.length > reworkStart ? String(followups[followups.length - 1].source?.kind ?? "") : "",
};

// 用户没说话之前最多连着返工 2 次：再来两轮，总数应该停在 2
for (let index = 0; index < 2; index += 1) {
	await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "smoke-session", milestone: true });
	await new Promise((resolve) => setTimeout(resolve, 100));
}
report.reworkCap = { total: followups.length - reworkStart };
const dbgRework = await call("/dsh-aux-judge/debug", "GET", "/dsh-aux-judge/debug");
const dbgReworkBody = JSON.parse(dbgRework.raw);
report.reworkDebug = {
	on: dbgReworkBody.rework?.on === true,
	skippedCap: (dbgReworkBody.rework?.log ?? []).some((row) => row.skipped === "streak-cap"),
	agentsAvailable: dbgReworkBody.agents?.available === true,
	agentsCount: dbgReworkBody.agents?.count ?? -1,
};

// 用户一说新话，连续计数清零，又能返工
emit(session, { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "继续" }] } });
const dbgReset = JSON.parse((await call("/dsh-aux-judge/debug", "GET", "/dsh-aux-judge/debug")).raw);
report.reworkReset = { streak: dbgReset.rework?.streak?.["smoke-session"] ?? -1 };
await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "smoke-session", milestone: true });
await new Promise((resolve) => setTimeout(resolve, 100));
report.reworkReset.total = followups.length - reworkStart;

// 关掉开关：一个字都不排
await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", {
	provider: "demo",
	model: "demo-model",
	effort: "high",
	autoReview: true,
	autoMinSeconds: 0,
	injectReview: false,
	reworkOnIssue: false,
});
const offStart = followups.length;
await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", { sessionId: "smoke-session", milestone: true });
await new Promise((resolve) => setTimeout(resolve, 100));
report.reworkOff = { added: followups.length - offStart };

await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", { provider: "demo", model: "demo-model", effort: "high", autoReview: false, injectReview: true });
// 关掉自动复核，别把用户配置留在开着
await call("/dsh-aux-judge/config", "POST", "/dsh-aux-judge/config", { provider: "demo", model: "demo-model", effort: "high", autoReview: false });

// 模拟重启：换一个全新的模块实例（ESM 按 URL 缓存，加查询参数强制重新求值），
// 再从磁盘读同一个会话的历史 —— 能读到才说明真的落盘了。
const fresh = await import(`${pathToFileURL(ENTRY).href}?reload=1`);
const freshHandlers = new Map();
const freshCtx = {
	...ctx,
	inject(deps, fn) {
		fn({
			effect(inner) {
				inner();
				return () => {};
			},
			webServer: { register(def) { freshHandlers.set(def.path, def.handler); return () => {}; } },
			tools: { register(def) { freshHandlers.set("tool:" + def.name, def); return () => {}; } },
		});
	},
};
fresh.apply(freshCtx);
const rerr = await new Promise((resolve) => {
	const res = { statusCode: 0, setHeader() {}, end(payload) { resolve({ statusCode: this.statusCode, raw: payload ?? "" }); }, write() {} };
	freshHandlers.get("/dsh-aux-judge/reviews")(makeReq("GET", "/dsh-aux-judge/reviews?limit=5&sessionId=smoke-session"), res);
});
report.afterRestart = { status: rerr.statusCode, count: JSON.parse(rerr.raw).reviews.length, verdict: JSON.parse(rerr.raw).reviews[0]?.verdict };

// /ping：本意是"确认导进 profile 的到底是不是新代码"。
// 这里同时防住一类真 bug：路由里引用了没定义的符号，只有真去打才会炸。
const ping = await call("/dsh-aux-judge/ping", "GET", "/dsh-aux-judge/ping");
report.ping = { status: ping.statusCode, body: String(ping.raw ?? "").slice(0, 140) };

// ── 会话隔离：两个会话的面板同时开着，A 的裁决不许出现在 B 的面板里 ──
function openPanel(sessionId) {
	const frames = [];
	const res = {
		statusCode: 0,
		setHeader() {},
		write(chunk) {
			frames.push(String(chunk));
			return true;
		},
		end() {},
		on() {},
	};
	handlers.get("/dsh-aux-judge/events")(
		makeReq("GET", "/dsh-aux-judge/events" + (sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : "")),
		res,
	);
	return { frames, text: () => frames.join("") };
}
const panelA = openPanel("smoke-session");
const panelB = openPanel("other-session");
await call("/dsh-aux-judge/review", "POST", "/dsh-aux-judge/review", {
	decision: "只属于 smoke-session 的那个决定",
	sessionId: "smoke-session",
});
const textA = panelA.text();
const textB = panelB.text();
report.sseIsolation = {
	aReview: (textA.match(/event: review/g) ?? []).length,
	bReview: (textB.match(/event: review/g) ?? []).length,
	bHasDecision: textB.includes("只属于 smoke-session 的那个决定"),
	bStart: (textB.match(/event: start/g) ?? []).length,
	aHasReviewEvent: textA.includes("event: review"),
};

// 没有会话身份的历史查询：只能是空，不许把别的会话拼进来
const noSessionHistory = await call("/dsh-aux-judge/reviews", "GET", "/dsh-aux-judge/reviews?limit=5");
report.historyNoSession = { count: JSON.parse(noSessionHistory.raw).reviews?.length ?? -1 };
const noSessionTool = await historyTool.execute({ limit: 5 }, {});
report.historyToolNoSession = { scope: noSessionTool.scope, count: noSessionTool.count };

console.log(JSON.stringify(report, null, 2));

// 清理：临时目录整个删掉。真实数据目录一次都没碰过。
rmSync(DATA, { recursive: true, force: true });
console.log("cleaned: temp data dir removed (real config untouched)");

// 基本断言：不通过就退出非 0，别让"只是打印了一遍"冒充通过。
const problems = [];
if (report.ping.status !== 200) problems.push(`ping: 期望 200，实际 ${report.ping.status} —— ${report.ping.body}`);
else if (!report.ping.body.includes(PKG_VERSION)) problems.push(`ping: 版本号不是 ${PKG_VERSION} —— ${report.ping.body}`);
if (!Array.isArray(report.tools) || report.tools.length !== 2) problems.push(`tools: 期望注册 2 个，实际 ${JSON.stringify(report.tools)}`);
if (report.effectErrors.length > 0) problems.push(`effectErrors: ${JSON.stringify(report.effectErrors)}`);
if (report.injectErrors.length > 0) problems.push(`injectErrors: ${JSON.stringify(report.injectErrors)}`);
if (!report.injection?.registered) problems.push("injection: 没注册 systemPrompt 注入面");
if (!report.injection?.hasHeader) problems.push("injection: 注入文本缺少「辅助模型评审 · 自动注入」抬头");
if (!report.injection?.hasVerdict) problems.push("injection: 注入文本里没有裁决正文");
if (report.injectionNextTurn !== true) problems.push("injection: 下一轮没有继续注入");
if (report.injectionExpired !== true) problems.push("injection: 过期后没有自动消失");
if (report.injectionNoSession !== true) problems.push("injection: 没有会话身份时仍在注入 —— 会串到别的会话里");
if (report.injectionOff !== true) problems.push("injection: 关掉开关后还在注入");
if (report.debug?.status !== 200) problems.push(`debug: 期望 200，实际 ${report.debug?.status}`);
if (!report.rework?.hasHeader) problems.push("rework: 返工消息缺少「辅助模型复核 · 请你返工」抬头");
if (!report.rework?.hasVerdict) problems.push("rework: 返工消息里没有裁决正文");
if (!report.rework?.noUserWords) problems.push("rework: 返工消息没标明「不是用户说的话」");
if (report.rework?.source !== "dsh-aux-judge") problems.push(`rework: source.kind 不是插件名 —— ${JSON.stringify(report.rework?.source)}`);
if (report.reworkAuto?.added !== 0) problems.push(`rework: 每轮自动复核不该返工，实际排了 ${report.reworkAuto?.added}`);
if (report.rework?.followups !== 1) problems.push(`rework: 第一轮应当排 1 次，实际 ${report.rework?.followups}`);
if (report.reworkCap?.total !== 2) problems.push(`rework: 连续上限应当是 2，实际 ${report.reworkCap?.total}`);
if (!report.reworkDebug?.on) problems.push("rework: /debug 里开关状态不对");
if (!report.reworkDebug?.skippedCap) problems.push("rework: 到上限没有记 streak-cap");
if (!report.reworkDebug?.agentsAvailable) problems.push("rework: /debug 里没看到 agents 服务");
if (report.reworkReset?.streak !== 0) problems.push(`rework: 用户说话后计数没清零 —— ${report.reworkReset?.streak}`);
if (report.reworkReset?.total !== 3) problems.push(`rework: 清零后应当能再排 1 次，实际累计 ${report.reworkReset?.total}`);
if (report.reworkOff?.added !== 0) problems.push(`rework: 关掉开关还在排 —— ${report.reworkOff?.added}`);
if (report.sseIsolation?.aReview < 1) problems.push(`sse: 自己的会话应当收到裁决，实际 ${report.sseIsolation?.aReview}`);
if (report.sseIsolation?.bReview !== 0) problems.push(`sse: 别的会话收到了裁决 —— ${report.sseIsolation?.bReview} 条`);
if (report.sseIsolation?.bHasDecision) problems.push("sse: 别的会话的面板里出现了本次决定原文");
if (report.sseIsolation?.bStart !== 0) problems.push(`sse: 别的会话收到了 start —— ${report.sseIsolation?.bStart}`);
if (report.historyNoSession?.count !== 0) problems.push(`history: 没有会话身份时返回了 ${report.historyNoSession?.count} 条（应当 0）`);
if (report.historyToolNoSession?.count !== 0) problems.push(`history tool: 没有会话身份时返回了 ${report.historyToolNoSession?.count} 条（应当 0）`);
if (report.historyToolNoSession?.scope !== "none") problems.push(`history tool: scope 应当是 none —— ${report.historyToolNoSession?.scope}`);

if (problems.length > 0) {
	console.error("\nFAILED:\n" + problems.map((line) => `  - ${line}`).join("\n"));
	process.exit(1);
}
console.log("host smoke ok");