// 回归烟测：锁住「请求其实失败了，面板却显示用时 0.0 秒的有条件同意」这个 bug。
//
// 真实宿主里，适配器失败不抛异常，而是以 finish 分片返回 { reason: { kind: "error", failure } }。
// 老代码只累加 text-delta，于是拿到空文本 → parseVerdict 兜底 → 编出一个"有条件同意 50%"。
// 这里逐个场景验证：失败必须变成可见的错误，绝不变成假裁决。
import { mkdtempSync, rmSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRY = fileURLToPath(new URL("../lib/index.js", import.meta.url));
const DATA = mkdtempSync(join(tmpdir(), "aux-judge-fail-"));
process.env.DSH_AUX_JUDGE_DATA_DIR = DATA;

const handlers = new Map();
const fakeCtx = {
	get(name) {
		if (name === "llm") return fakeCtx.llm;
		if (name === "connection") return { requestRejection: () => undefined };
		return undefined;
	},
	on() {},
	inject(_deps, run) {
		run({ effect: (fn) => fn(), webServer: { register: ({ path, handler }) => handlers.set(path, handler) }, tools: { register() {} } });
	},
	effect(fn) {
		return fn();
	},
};

const mod = await import(pathToFileURL(ENTRY).href);
mod.apply(fakeCtx);

// 0.4.2 起开关按会话走，默认关：先把测试会话打开
await post("/dsh-aux-judge/session", { sessionId: "fail-session", enabled: true });

/** 用假 llm 发一次复核，返回 HTTP 状态与响应体。 */
async function reviewWith(streamFactory, decision = "把旧配置目录直接删掉") {
	fakeCtx.llm = {
		async listProviders() {
			return [{ id: "demo", name: "Demo" }];
		},
		async listModels() {
			return [{ id: "m1", name: "M1" }];
		},
		async resolveModelInfo() {
			return { name: "M1", reasoning: { efforts: [], defaultEffort: "" } };
		},
		stream: streamFactory,
	};
	await post("/dsh-aux-judge/config", { provider: "demo", model: "m1", effort: "" });
	return post("/dsh-aux-judge/review", { decision, sessionId: "fail-session" });
}

async function post(path, body) {
	const handler = handlers.get(path);
	if (!handler) throw new Error(`route missing: ${path}`);
	const payload = Buffer.from(JSON.stringify(body), "utf8");
	const req = Object.assign(
		(function* () {
			yield payload;
		})(),
		{ method: "POST", url: path, headers: { "content-type": "application/json" }, on() {} },
	);
	const res = {
		statusCode: 0,
		headers: {},
		body: "",
		setHeader(k, v) {
			this.headers[k] = v;
		},
		end(chunk) {
			if (chunk !== undefined) this.body = String(chunk);
		},
	};
	await handler(req, res);
	let parsed = null;
	try {
		parsed = JSON.parse(res.body);
	} catch {
		parsed = res.body;
	}
	return { status: res.statusCode, body: parsed };
}

const results = {};

// 1) 适配器失败以 finish 分片返回（真实形状）：必须报错，不能出假裁决。
results.adapterError = await reviewWith(async function* () {
	yield { type: "finish", reason: { kind: "error", failure: { message: "401 invalid api key", code: "UNAUTHORIZED", status: 401 } } };
});

// 2) 完全没有文本也没有 finish（provider 直接空流）：也必须报错。
results.emptyStream = await reviewWith(async function* () {
	yield { type: "reasoning-delta", text: "想了很久但什么都没说" };
});

// 3) 被中断：必须报"被中断"，不是"同意"。
results.aborted = await reviewWith(async function* () {
	yield { type: "finish", reason: { kind: "aborted", failure: { message: "user cancelled", code: "ABORTED" } } };
});

// 4) 正常但没按 JSON 格式回答：如实标成「未给出结论」，信心为空，不能编 50%。
results.unstructured = await reviewWith(async function* () {
	yield { type: "text-delta", index: 0, text: "我觉得这个决定还行，但你最好先备份一下。" };
	yield { type: "finish", reason: { kind: "stop" } };
});

// 5) 正常 JSON：照旧工作。
results.ok = await reviewWith(async function* () {
	yield { type: "text-delta", index: 0, text: '{"verdict":"oppose","confidence":0.9,"summary":"别删","risks":[],"changes":[],"missing":[],"basisComplete":true}' };
	yield { type: "finish", reason: { kind: "stop" } };
});

// 6) 锁住本次 bug 的根因：messages 的 content 必须是内容块数组。
//    pi-ai 适配器对 message.content 调 .filter()，传字符串会抛 TypeError；
//    而适配器不把异常抛给调用方，只在流里给一个 finish 分片 —— 于是静默变成空回答。
//    这里直接检查插件实际交给 llm.stream 的 options 形状。
let capturedOptions = null;
{
	const seen = [];
	fakeCtx.llm.stream = async function* (options) {
		seen.push(options);
		yield { type: "text-delta", index: 0, text: '{"verdict":"agree","confidence":0.8,"summary":"可以","risks":[],"changes":[],"missing":[],"basisComplete":true}' };
		yield { type: "finish", reason: { kind: "stop" } };
	};
	await post("/dsh-aux-judge/review", { decision: "直接删掉旧配置目录", sessionId: "fail-session" });
	capturedOptions = seen[0] ?? null;
}

// 7) 自愈：换过模型后，存下来的思考强度档位新模型可能没有。
//    这种情况要降级成默认档并说明，而不是甩一个 UNSUPPORTED_REASONING_EFFORT 让人去翻设置。
let effortDowngrade = null;
{
	await post("/dsh-aux-judge/config", { provider: "demo", model: "m1", effort: "max" });
	fakeCtx.llm = {
		async listProviders() {
			return [{ id: "demo", name: "Demo" }];
		},
		async listModels() {
			return [{ id: "m1", name: "M1" }];
		},
		async resolveModelInfo() {
			// 这个模型完全没有思考强度档位
			return { name: "M1", reasoning: { efforts: [], defaultEffort: "" } };
		},
		stream: async function* () {
			yield { type: "text-delta", index: 0, text: '{"verdict":"agree","confidence":0.7,"summary":"可以","risks":[],"changes":[],"missing":[],"basisComplete":true}' };
			yield { type: "finish", reason: { kind: "stop" } };
		},
	};
	const row = await post("/dsh-aux-judge/review", { decision: "继续", sessionId: "fail-session" });
	effortDowngrade = {
		status: row.status,
		verdict: row.body?.review?.verdict,
		effort: row.body?.review?.effort,
		effortNote: row.body?.review?.effortNote,
	};
}

// 8) 真评审形态：先写散文分析，末尾给 ```json 围栏。
//    分析要原样留下（那才是"参考意见"），围栏里的结构化结论要能取出来，且不能把 JSON 漏进正文。
let richReview = null;
{
	await post("/dsh-aux-judge/config", { provider: "demo", model: "m1", effort: "" });
	fakeCtx.llm = {
		async listProviders() {
			return [{ id: "demo", name: "Demo" }];
		},
		async listModels() {
			return [{ id: "m1", name: "M1" }];
		},
		async resolveModelInfo() {
			return { name: "M1", reasoning: { efforts: [], defaultEffort: "" } };
		},
		stream: async function* () {
			const body = [
				"第一段：主模型把删目录当成可回滚的操作，但 plugins-data 下没有备份。",
				"",
				"第二段：它也没有验证重启之后还读不读得到配置。",
				"",
				"```json",
				'{"verdict":"pause","confidence":0.8,"headline":"删之前先备份",',
				'"flaws":[{"claim":"删除可回滚","problem":"没有备份，删了就没了","severity":"high"}],',
				'"omissions":[{"point":"没验证重启后能否读到配置","why":"可能直接丢配置"}],',
				'"risks":[],"revision":[{"step":"先整目录复制一份","detail":"cp -r plugins-data/xxx plugins-data/xxx.bak"}],',
				'"alternative":"","missingInfo":[],"basisComplete":true}',
				"```",
			].join("\n");
			yield { type: "text-delta", index: 0, text: body };
			yield { type: "finish", reason: { kind: "stop" } };
		},
	};
	const row = await post("/dsh-aux-judge/review", { decision: "删掉配置目录后重建", sessionId: "fail-session" });
	const review = row.body?.review ?? {};
	richReview = {
		status: row.status,
		verdict: review.verdict,
		headline: review.headline,
		keepsProse: typeof review.analysis === "string" && review.analysis.indexOf("第一段") >= 0,
		analysisClean: typeof review.analysis === "string" && review.analysis.indexOf("verdict") < 0 && review.analysis.indexOf("```") < 0,
		flaws: Array.isArray(review.flaws) ? review.flaws.length : -1,
		omissions: Array.isArray(review.omissions) ? review.omissions.length : -1,
		revision: Array.isArray(review.revision) ? review.revision.length : -1,
		revisionDetail: review.revision?.[0]?.detail ?? "",
		changesCompat: Array.isArray(review.changes) ? review.changes.length : -1,
	};
}

const report = {
	adapterError: { status: results.adapterError.status, message: results.adapterError.body?.message, hasReview: Boolean(results.adapterError.body?.review) },
	emptyStream: { status: results.emptyStream.status, message: results.emptyStream.body?.message, hasReview: Boolean(results.emptyStream.body?.review) },
	aborted: { status: results.aborted.status, message: results.aborted.body?.message, hasReview: Boolean(results.aborted.body?.review) },
	unstructured: {
		status: results.unstructured.status,
		verdict: results.unstructured.body?.review?.verdict,
		confidence: results.unstructured.body?.review?.confidence,
		unparsed: results.unstructured.body?.review?.unparsed,
	},
	ok: { status: results.ok.status, verdict: results.ok.body?.review?.verdict, confidence: results.ok.body?.review?.confidence },
	shape: {
		hasSystem: typeof capturedOptions?.system === "string" && capturedOptions.system.length > 0,
		messageCount: Array.isArray(capturedOptions?.messages) ? capturedOptions.messages.length : -1,
		contentIsArray: Array.isArray(capturedOptions?.messages?.[0]?.content),
		contentBlocks: Array.isArray(capturedOptions?.messages?.[0]?.content)
			? capturedOptions.messages[0].content.map((block) => block?.type)
			: null,
	},
	effortDowngrade,
	richReview,
};

const problems = [];
const expectError = (name, row) => {
	if (row.status < 400) problems.push(`${name}: 期望失败，实际 ${row.status}`);
	if (row.hasReview) problems.push(`${name}: 失败时不应该返回 review 对象`);
	if (!row.message) problems.push(`${name}: 没有给出可读的失败原因`);
};
expectError("adapterError", report.adapterError);
expectError("emptyStream", report.emptyStream);
expectError("aborted", report.aborted);
if (report.unstructured.verdict !== "unknown") problems.push(`unstructured: verdict 应为 unknown，实际 ${report.unstructured.verdict}`);
if (report.unstructured.confidence !== null) problems.push(`unstructured: 信心应为 null，实际 ${report.unstructured.confidence}`);
if (report.unstructured.unparsed !== true) problems.push("unstructured: 应标记 unparsed");
if (report.ok.status !== 200) problems.push(`ok: 期望 200，实际 ${report.ok.status}`);
if (report.ok.verdict !== "oppose") problems.push(`ok: verdict 应为 oppose，实际 ${report.ok.verdict}`);

// 形状断言：这三条一旦回归，真实 provider 上就会重新变成"用时 0.0 秒的假裁决"。
if (!report.shape.hasSystem) problems.push("shape: 没有传 system（复核提示词丢失）");
if (report.shape.messageCount !== 1) problems.push(`shape: messages 应为 1 条，实际 ${report.shape.messageCount}`);
if (report.shape.contentIsArray !== true) problems.push("shape: messages[0].content 必须是内容块数组，不能是字符串");
if (JSON.stringify(report.shape.contentBlocks) !== '["text"]') problems.push(`shape: content 块类型应为 ["text"]，实际 ${JSON.stringify(report.shape.contentBlocks)}`);

// 自愈：不报错、降级成默认档、并且在卡片上说明。
if (report.effortDowngrade.status !== 200) problems.push(`effortDowngrade: 期望 200，实际 ${report.effortDowngrade.status}`);
if (report.effortDowngrade.effort !== "") problems.push(`effortDowngrade: effort 应被清空，实际 ${JSON.stringify(report.effortDowngrade.effort)}`);
if (!report.effortDowngrade.effortNote) problems.push("effortDowngrade: 缺少 effortNote 说明");

// 散文 + json 围栏：分析与结论都要拿到，且不能把 JSON 当成分析正文。
if (report.richReview.status !== 200) problems.push(`richReview: 期望 200，实际 ${report.richReview.status}`);
if (report.richReview.verdict !== "pause") problems.push(`richReview: verdict 应为 pause，实际 ${report.richReview.verdict}`);
if (report.richReview.headline !== "删之前先备份") problems.push(`richReview: headline 丢失，实际 ${JSON.stringify(report.richReview.headline)}`);
if (report.richReview.keepsProse !== true) problems.push("richReview: 分析正文没保留下来（只剩结构化结论等于没参考意见）");
if (report.richReview.analysisClean !== true) problems.push("richReview: 分析正文里漏进了 JSON 或代码围栏");
if (report.richReview.flaws !== 1) problems.push(`richReview: flaws 应为 1，实际 ${report.richReview.flaws}`);
if (report.richReview.omissions !== 1) problems.push(`richReview: omissions 应为 1，实际 ${report.richReview.omissions}`);
if (report.richReview.revision !== 1) problems.push(`richReview: revision 应为 1，实际 ${report.richReview.revision}`);
if (!report.richReview.revisionDetail) problems.push("richReview: 改法缺具体做法（detail）");
if (report.richReview.changesCompat !== 1) problems.push("richReview: changes 兼容字段没跟着生成");

console.log(JSON.stringify(report, null, 2));
rmSync(DATA, { recursive: true, force: true });
if (problems.length > 0) {
	console.error("\nFAILED:\n" + problems.map((line) => `  - ${line}`).join("\n"));
	process.exit(1);
}
console.log("\nfailure-paths smoke ok：失败一律可见，绝不编造假裁决");
