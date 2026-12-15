/**
 * dsh-aux-judge — 浏览器半边（dsh.client bundle）
 *
 * 1) 侧边栏「设置 → 辅助裁决」：选 provider / 模型 / 思考强度，实时看到模型目录变化。
 * 2) 右侧栏「辅助裁决」tab：手动让辅助模型复核 lead 的决定，历史裁决留在内存里。
 *
 * 模型目录不用本地缓存做权威：宿主监听 llm/models-updated 与 llm/adapters-updated，
 * 通过 SSE 推到浏览器；打开面板时立即拉一次；SSE 断线期间用 8s 轮询兜底。
 */
(function () {
	try {
		if (typeof window !== "undefined" && window.__DSH_AUX_JUDGE_CLIENT__) return;
		if (typeof window !== "undefined") window.__DSH_AUX_JUDGE_CLIENT__ = true;
	} catch {
		return;
	}

	window.__ModuleLoader__.load({
		id: "dsh-aux-judge",
		factory: function (require) {
			var module = { exports: {} };
			var exports = module.exports;
			var React = require("react");

			var h = React.createElement;

			/**
			 * 下拉选项：如果已保存的值不在实时目录里（模型被删了、provider 暂时不可用、
			 * 或目录还没拉回来），仍然把这个值渲染成一个选项，避免重启后看起来"没记住"。
			 */
			function optionsWithSaved(rows, saved, t, label) {
				var list = rows || [];
				var value = saved || "";
				var out = [];
				var found = false;
				list.forEach(function (row) {
					if (row.id === value) found = true;
					out.push(h("option", { key: row.id, value: row.id }, label(row)));
				});
				if (value !== "" && !found) {
					out.unshift(h("option", { key: "__saved__", value: value }, t("settings.savedValue").replace("{v}", value)));
				}
				return out;
			}

			var useState = React.useState;
			var useEffect = React.useEffect;
			var useRef = React.useRef;
			var useMemo = React.useMemo;
			var useCallback = React.useCallback;

			var NS = "dsh-aux-judge";
			var KEY = "aux-judge";
			var API = "/dsh-aux-judge";
			var POLL_MS = 8000;

			/* ───────────────────────── 文案 ───────────────────────── */

			var ZH = {
				"settings.title": "辅助裁决",
				"settings.desc": "在做不可逆或影响面大的判断前，让另一个模型复核一遍。lead 用 aux_judge 工具调用；右侧栏也能手动复核。",
				"settings.model": "辅助模型",
				"settings.provider": "Provider",
				"settings.effort": "思考强度",
				"settings.effort.none": "不指定（用模型默认）",
				"settings.inherit": "温度、最大输出 token、请求超时都跟随该模型在 DSH 里的配置，这里不另设。",
				"settings.savedValue": "{v}（已保存，当前列表里没有）",
				"settings.save": "保存",
				"settings.saving": "保存中…",
				"settings.saved": "已保存",
				"settings.reload": "刷新模型目录",
				"settings.pick.provider": "请选择 provider",
				"settings.pick.model": "请选择模型",
				"settings.live": "实时同步",
				"settings.offline": "连接断开，改为每 8 秒轮询",
				"settings.catalogAt": "目录更新于 {time}",
				"settings.empty": "还没有可用的模型：先在 DSH 里配置一个 provider。",
				"settings.error": "读取失败",
				"tab.title": "辅助裁决",
				"tab.guide": "用另一个模型复核 lead 的决定",
				"panel.decision": "要复核的决定",
				"panel.decision.ph": "写清动作与范围，例如：把 plugins-data 下的 config.json 直接删除后重建",
				"panel.basis": "依据（可选，但辅助模型只信这里写的东西）",
				"panel.basis.ph": "读到的事实、用户的明确要求、验证结果",
				"panel.stakes": "影响面（可选）",
				"panel.stakes.ph": "会动到哪些文件、能否回滚、代价多大",
				"panel.run": "复核",
				"panel.running": "复核中…",
				"panel.empty": "还没有裁决记录。左侧填好决定后点「复核」，或在对话里让 lead 调用 aux_judge。",
				"panel.history": "本会话历史",
				"panel.expand": "展开这条",
				"panel.collapse": "收起这条",
				"panel.expandAll": "展开全部",
				"panel.collapseAll": "全部收起",
				"panel.notConfigured": "还没有选辅助模型：先去「设置 → 辅助裁决」选一个。",
				"panel.refresh": "刷新",
				"panel.elapsed": "用时 {s} 秒",
				"panel.confidence": "信心 {p}%",
				"panel.risks": "风险点",
				"panel.flaws": "判断里站不住的地方",
				"panel.omissions": "漏掉的",
				"panel.revision": "改法",
				"panel.alternative": "另一种做法",
				"panel.truncated": "这次回答撞到模型的最大输出 token 上限，结论可能被截断",
				"panel.changes": "建议的最小改动",
				"panel.missing": "还缺的信息",
				"panel.basisIncomplete": "依据不完整，这份意见仅供参考",
								"panel.configTitle": "辅助模型",
				"panel.auto": "本会话启用评审",
				"panel.autoHint": "只对这个会话生效，别的会话各管各的；默认关。打开后每轮结束自动复核，意见放进下一轮",
				"panel.inject": "自动注入下一轮",
				"panel.injectHint": "复核完成后，把它的意见直接放进下一轮上下文，lead 不用主动去取",
				"panel.rework": "阶段性完工有问题就让 lead 返工",
				"panel.reworkHint": "只在「阶段性完工复核」时生效：每轮的自动复核不会返工；点上面复核时勾着那个框，才算完工复核。会多一次真实请求，你说一句话之前最多连开 2 次",
				"panel.milestone": "阶段性完工复核",
				"panel.askTitle": "辅助模型申请读取这些文件",
				"panel.askApprove": "允许",
				"panel.askDeny": "拒绝",
				"panel.askHint": "允许后这个会话记住这批路径，以后不再问；拒绝就按现有信息出结论",
				"panel.files": "让辅助模型读项目文件",
				"panel.filesHint": "只读会话里提到过的文件，而且只在当前会话的工作目录里；最多 8 个、每个前 8000 字。配置密钥、.env、node_modules 这类不会读", 
				"panel.read": "已读取 {n} 行对话",
				"panel.readEmpty": "还没读到对话内容",
				"panel.noTranscript": "还没读到这个会话的对话内容：先在对话里说一句、等 lead 回一句，再点复核。",
				"panel.pickFirst": "先在上面选一个辅助模型，才能复核。",
				"panel.readHint": "等这个会话里有 lead 的回复后再复核。",
				"panel.noSession": "读不到当前是哪个会话：把面板开在当前对话上再试。",
				"panel.autoError": "自动复核失败",
				"panel.idle": "这个会话还没发过复核请求",
				"panel.requesting": "复核中… {s} 秒",
				"panel.lastDone": "上次 {time} · 用时 {s} 秒 · {verdict}",
				"panel.lastError": "上次 {time} 请求失败：{msg}",
				"panel.autoOn": "本会话已启用：每轮结束后最多每 {s} 秒跑一次",
				"panel.autoOff": "本会话未启用：不自动复核、不注入、也不让 lead 调工具",
				"panel.blocked": "按钮为什么点不了：{why}",
				"panel.why.notConfigured": "还没选辅助模型",
				"panel.why.sessionOff": "这个会话还没启用辅助评审：把上面「本会话启用评审」打开",
				"panel.why.noSession": "读不到当前是哪个会话",
				"panel.why.noTranscript": "这个会话里还没有内容可复核",
				"panel.why.running": "上一次还在跑",
				"panel.usage": "这次用了 {in} 输入 / {out} 输出 token",
				"panel.requests": "本次进程累计 {n} 次请求，失败 {f} 次",
"verdict.agree": "同意",
				"verdict.conditional": "有条件同意",
				"verdict.pause": "建议暂停",
				"verdict.oppose": "反对",
				"verdict.unknown": "未给出结论",
			};

			var EN = {
				"settings.title": "Aux judge",
				"settings.desc": "Let a second model review a decision before it is acted on. Lead calls it through aux_judge; the right sidebar can also run a review by hand.",
				"settings.model": "Aux model",
				"settings.provider": "Provider",
				"settings.effort": "Reasoning effort",
				"settings.effort.none": "Unspecified (model default)",
				"settings.inherit": "Temperature, max output tokens and request timeout all follow this model's configuration in DSH.",
				"settings.savedValue": "{v} (saved, not in the current list)",
				"settings.save": "Save",
				"settings.saving": "Saving…",
				"settings.saved": "Saved",
				"settings.reload": "Refresh model list",
				"settings.pick.provider": "Select a provider",
				"settings.pick.model": "Select a model",
				"settings.live": "Live",
				"settings.offline": "Stream disconnected, polling every 8s",
				"settings.catalogAt": "Model list updated {time}",
				"settings.empty": "No models yet: configure a provider in DSH first.",
				"settings.error": "Load failed",
				"tab.title": "Aux judge",
				"tab.guide": "Review the lead's decision with another model",
				"panel.decision": "Decision to review",
				"panel.decision.ph": "State the action and its scope, e.g. delete config.json and rebuild it",
				"panel.basis": "Grounds (optional; the aux model trusts only what is written here)",
				"panel.basis.ph": "Facts read, explicit user requirements, verification results",
				"panel.stakes": "Impact (optional)",
				"panel.stakes.ph": "Files touched, whether it can be rolled back, cost",
				"panel.run": "Review",
				"panel.running": "Reviewing…",
				"panel.empty": "No reviews yet. Fill in a decision and press Review, or ask lead to call aux_judge.",
				"panel.history": "This session",
				"panel.expand": "Expand",
				"panel.collapse": "Collapse",
				"panel.expandAll": "Expand all",
				"panel.collapseAll": "Collapse all",
				"panel.notConfigured": "No aux model selected yet: pick one in Settings → Aux judge.",
				"panel.refresh": "Refresh",
				"panel.elapsed": "{s}s",
				"panel.confidence": "{p}% confidence",
				"panel.risks": "Risks",
				"panel.flaws": "Where the judgment fails",
				"panel.omissions": "Missed",
				"panel.revision": "How to fix",
				"panel.alternative": "Another approach",
				"panel.truncated": "The reply hit the model max output tokens, so it may be cut off",
				"panel.changes": "Suggested minimal changes",
				"panel.missing": "Missing information",
				"panel.basisIncomplete": "Grounds incomplete; treat this as a hint only",
								"panel.configTitle": "Aux model",
				"panel.auto": "Review in this session",
				"panel.autoHint": "Per session only - other sessions keep their own switch. Off by default. When on: review after each turn, notes go into the next turn",
				"panel.inject": "Inject into next turn",
				"panel.injectHint": "After a review finishes, put it into the next turn's context so the lead sees it without asking",
				"panel.rework": "Rework the lead when a milestone has issues",
				"panel.reworkHint": "Only applies to milestone checks: per-turn auto reviews never rework. Tick the box above when you click Review to treat it as a milestone check. Costs one real request; at most 2 in a row before you speak",
				"panel.milestone": "Milestone check",
				"panel.askTitle": "The reviewer asks to read these files",
				"panel.askApprove": "Allow",
				"panel.askDeny": "Deny",
				"panel.askHint": "Allowing remembers these paths for this session; denying keeps the review as-is",
				"panel.files": "Let the reviewer read project files",
				"panel.filesHint": "Reads only files mentioned in this session, only inside its working directory: at most 8 files, first 8k chars each. Secrets, .env and node_modules are never read",
				"panel.read": "{n} transcript lines read",
				"panel.readEmpty": "No transcript yet",
				"panel.noTranscript": "No transcript for this session yet: send a message, let the lead reply, then retry.",
				"panel.pickFirst": "Pick an auxiliary model above first.",
				"panel.readHint": "Retry once the lead has replied in this session.",
				"panel.noSession": "Cannot tell which session this is: open the panel on the current conversation.",
				"panel.autoError": "Auto review failed",
				"panel.idle": "No review request in this session yet",
				"panel.requesting": "Reviewing… {s}s",
				"panel.lastDone": "Last {time} · {s}s · {verdict}",
				"panel.lastError": "Last request at {time} failed: {msg}",
				"panel.autoOn": "On in this session: at most once every {s}s after a turn",
				"panel.autoOff": "Off in this session: no auto review, no injection, no tool calls",
				"panel.blocked": "Why the button is disabled: {why}",
				"panel.why.notConfigured": "no aux model selected",
				"panel.why.sessionOff": "Review is off in this session: turn on the switch above",
				"panel.why.noSession": "current session is unknown",
				"panel.why.noTranscript": "nothing in this session to review yet",
				"panel.why.running": "a request is still running",
				"panel.usage": "This request used {in} input / {out} output tokens",
				"panel.requests": "{n} requests, {f} failed in this process",
"verdict.agree": "Agree",
				"verdict.conditional": "Agree with changes",
				"verdict.pause": "Pause",
				"verdict.oppose": "Oppose",
				"verdict.unknown": "No verdict",
			};

			/* ───────────────────────── 网络 ───────────────────────── */

			function readBody(response) {
				return response.text().then(function (text) {
					var data = null;
					try {
						data = text ? JSON.parse(text) : null;
					} catch {
						data = null;
					}
					if (!response.ok) {
						var message = (data && (data.message || data.error)) || "HTTP " + response.status;
						var error = new Error(String(message));
						error.code = data && data.code;
						throw error;
					}
					return data;
				});
			}

			function apiGet(path) {
				return fetch(API + path, { headers: { accept: "application/json" }, cache: "no-store" }).then(readBody);
			}

			function apiPost(path, body) {
				return fetch(API + path, {
					method: "POST",
					headers: { "content-type": "application/json", accept: "application/json" },
					body: JSON.stringify(body || {}),
				}).then(readBody);
			}

			function secOf(ms) {
				var value = Number(ms);
				if (!Number.isFinite(value) || value < 0) return "0.0";
				return (value / 1000).toFixed(1);
			}

			function tokensOf(usage) {
				if (!usage || typeof usage !== "object") return null;
				var input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : Number.isFinite(usage.promptTokens) ? usage.promptTokens : null;
				var output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : Number.isFinite(usage.completionTokens) ? usage.completionTokens : null;
				if (input === null && output === null) return null;
				return { input: input ?? 0, output: output ?? 0 };
			}

			function clockOf(ms) {
				try {
					return new Date(ms).toLocaleTimeString();
				} catch {
					return "";
				}
			}

			/* ───────────────────────── 模型目录（SSE + 轮询） ───────────────────────── */

			function useLiveCatalog(enabled) {
				var [catalog, setCatalog] = useState(null);
				var [live, setLive] = useState(false);
				var [error, setError] = useState("");

				var load = useCallback(function () {
					return apiGet("/catalog")
						.then(function (data) {
							if (data && Array.isArray(data.providers)) {
								setCatalog(data);
								setError("");
							}
							return data;
						})
						.catch(function (cause) {
							setError(String((cause && cause.message) || cause));
							throw cause;
						});
				}, []);

				useEffect(
					function () {
						if (!enabled) return undefined;
						var stopped = false;
						load().catch(function () {});

						var source = null;
						try {
							source = new EventSource(API + "/events");
							source.addEventListener("open", function () {
								setLive(true);
							});
							source.addEventListener("error", function () {
								setLive(false);
							});
							source.addEventListener("catalog", function () {
								load().catch(function () {});
							});
						} catch {
							source = null;
						}

						var timer = setInterval(function () {
							if (stopped) return;
							if (source && source.readyState === 2) load().catch(function () {});
							else if (!source) load().catch(function () {});
						}, POLL_MS);

						return function () {
							stopped = true;
							clearInterval(timer);
							try {
								source && source.close();
							} catch {
								/* ignore */
							}
						};
					},
					[enabled, load],
				);

				return { catalog: catalog, live: live, error: error, reload: load };
			}

			/* ───────────────────────── 设置页 ───────────────────────── */

			/** apply 时记下的根 ctx：用来在渲染时读当前会话，避免只依赖 slot props。 */
			var ROOT_CTX = null;

						/**
			 * 当前会话 id：只认宿主传进来的 slot props（右侧栏 tab 的 `scope.sessionId` 是官方口径）。
			 * 拿不到就是拿不到 —— 绝不猜「最近活跃的会话」，否则会把 A 会话的决定按 B 会话复核。
			 */
			function resolveSessionId(props) {
				if (!props || typeof props !== "object") return "";
				var scope = props.scope;
				var candidates = [
					scope && scope.sessionId,
					scope && scope.session && scope.session.id,
					props.sessionId,
					props.session && props.session.id,
					props.session && props.session.sessionId,
				];
				for (var i = 0; i < candidates.length; i += 1) {
					if (typeof candidates[i] === "string" && candidates[i] !== "") return candidates[i];
				}
				return "";
			}

			function Field(props) {
				return h(
					"label",
					{ className: "aj-field" },
					h("span", { className: "aj-label" }, props.label),
					props.children,
					props.hint ? h("span", { className: "aj-hint" }, props.hint) : null,
				);
			}

			function SettingsSection(props) {
				var t = props.t || function (key) {
					return (ZH[key] || key);
				};
				var [config, setConfig] = useState(null);
				var [dirty, setDirty] = useState(false);
				var [saving, setSaving] = useState(false);
				var [savedAt, setSavedAt] = useState(0);
				var [notice, setNotice] = useState("");
				var [efforts, setEfforts] = useState(null);
				var live = useLiveCatalog(true);
				var catalog = live.catalog;

				useEffect(function () {
					apiGet("/config")
						.then(function (data) {
							if (data && typeof data === "object") setConfig(data);
						})
						.catch(function (cause) {
							setNotice(String((cause && cause.message) || cause));
						});
				}, []);

				var provider = config ? config.provider || "" : "";
				var model = config ? config.model || "" : "";

				useEffect(
					function () {
						if (!provider || !model) {
							setEfforts(null);
							return;
						}
						var cancelled = false;
						apiGet("/efforts?provider=" + encodeURIComponent(provider) + "&model=" + encodeURIComponent(model))
							.then(function (data) {
								if (!cancelled) setEfforts(data);
							})
							.catch(function () {
								if (!cancelled) setEfforts({ efforts: [] });
							});
						return function () {
							cancelled = true;
						};
					},
					[provider, model, catalog && catalog.version],
				);

				var providers = (catalog && catalog.providers) || [];
				var models = useMemo(
					function () {
						var row = providers.filter(function (item) {
							return item.id === provider;
						})[0];
						return row ? row.models : [];
					},
					[providers, provider],
				);

				function patch(changes) {
					setConfig(function (previous) {
						return Object.assign({}, previous || {}, changes);
					});
					setDirty(true);
					setNotice("");
				}

				function save() {
					if (!config) return;
					setSaving(true);
					apiPost("/config", config)
						.then(function (data) {
							if (data && typeof data === "object") setConfig(data);
							setDirty(false);
							setSavedAt(Date.now());
						})
						.catch(function (cause) {
							setNotice(String((cause && cause.message) || cause));
						})
						.then(function () {
							setSaving(false);
						});
				}

				var effortOptions = (efforts && efforts.efforts) || [];
				var catalogTime = catalog && catalog.updatedAt ? clockOf(catalog.updatedAt) : "";

				return h(
					"div",
					{ className: "aj-section" },
					h("div", { className: "aj-section-head" },
						h("div", null,
							h("div", { className: "aj-section-title" }, t("settings.title")),
							h("div", { className: "aj-section-desc" }, t("settings.desc")),
						),
						h("button", { type: "button", className: "aj-btn aj-btn-ghost", onClick: function () { live.reload().catch(function () {}); } }, t("settings.reload")),
					),

					h("div", { className: "aj-status" },
						h("span", { className: live.live ? "aj-dot aj-dot-on" : "aj-dot aj-dot-off" }),
						h("span", null, live.live ? t("settings.live") : t("settings.offline")),
						catalogTime ? h("span", { className: "aj-muted" }, " · " + t("settings.catalogAt").replace("{time}", catalogTime)) : null,
					),

					live.error || notice
						? h("div", { className: "aj-notice aj-notice-error" }, t("settings.error") + "：" + (live.error || notice))
						: null,

					providers.length === 0
						? h("div", { className: "aj-notice" }, t("settings.empty"))
						: null,

					h("div", { className: "aj-grid" },
						h(Field, { label: t("settings.provider") },
							h("select", {
								className: "aj-input",
								value: provider,
								onChange: function (event) {
									patch({ provider: event.target.value, model: "", effort: "" });
								},
							},
								h("option", { value: "" }, t("settings.pick.provider")),
								optionsWithSaved(providers, provider, t, function (row) { return row.name + " · " + row.models.length; }),
							),
						),
						h(Field, { label: t("settings.model") },
							h("select", {
								className: "aj-input",
								value: model,
								onChange: function (event) {
									patch({ model: event.target.value, effort: "" });
								},
							},
								h("option", { value: "" }, t("settings.pick.model")),
								optionsWithSaved(models, model, t, function (row) { return row.name; }),
							),
						),
						h(Field, {
							label: t("settings.effort"),
							hint: effortOptions.length === 0 && model ? t("settings.effort.none") : undefined,
						},
							h("select", {
								className: "aj-input",
								value: (config && config.effort) || "",
								onChange: function (event) {
									patch({ effort: event.target.value });
								},
							},
								h("option", { value: "" }, t("settings.effort.none")),
								optionsWithSaved(effortOptions, (config && config.effort) || "", t, function (row) { return row.name; }),
							),
						),
					),

					h("div", { className: "aj-hint" }, t("settings.inherit")),

					h("div", { className: "aj-actions" },
						h("button", { type: "button", className: "aj-btn aj-btn-primary", disabled: !dirty || saving, onClick: save },
							saving ? t("settings.saving") : t("settings.save"),
						),
						savedAt && !dirty ? h("span", { className: "aj-muted" }, t("settings.saved") + " · " + clockOf(savedAt)) : null,
					),
				);
			}

			/* ───────────────────────── 右侧栏面板 ───────────────────────── */

			var VERDICT_CLASS = {
				agree: "aj-v-agree",
				conditional: "aj-v-conditional",
				pause: "aj-v-pause",
				oppose: "aj-v-oppose",
				unknown: "aj-v-unknown",
			};

			function ReviewCard(props) {
				var t = props.t;
				var review = props.review;
				var verdict = review.verdict || "conditional";
				var badge = t("verdict." + verdict) || review.verdictLabel || verdict;
				var headline = review.headline || review.summary || "";
				var flaws = review.flaws || [];
				var omissions = review.omissions || [];
				var risks = review.risks || [];
				var revision = review.revision || [];
				var legacyChanges = review.changes || [];
				var missing = review.missing || [];

				function block(title, body) {
					if (!body) return null;
					return h("div", { className: "aj-block" }, h("div", { className: "aj-block-title" }, title), body);
				}

				var cardClass = VERDICT_CLASS[verdict] || "aj-v-conditional";
				var open = props.open !== false;
				var counts = [];
				if (risks.length > 0) counts.push(t("panel.risks") + " " + risks.length);
				if (flaws.length > 0) counts.push(t("panel.flaws") + " " + flaws.length);
				if (omissions.length > 0) counts.push(t("panel.omissions") + " " + omissions.length);
				var head = h(
					"div",
					{
						className: "aj-card-head aj-card-toggle",
						onClick: props.onToggle,
						role: "button",
						title: t(open ? "panel.collapse" : "panel.expand"),
					},
					h("span", { className: "aj-caret" }, open ? "\u25be" : "\u25b8"),
					h("span", { className: "aj-badge" }, badge),
					review.confidence !== null && review.confidence !== undefined
						? h("span", { className: "aj-muted" }, t("panel.confidence").replace("{p}", Math.round(review.confidence * 100)))
						: null,
					h("span", { className: "aj-muted aj-grow" }, review.modelName || review.model || ""),
					h("span", { className: "aj-muted" }, clockOf(review.createdAt)),
				);
				if (!open) {
					return h(
						"div",
						{ className: "aj-card aj-collapsed " + cardClass },
						head,
						headline ? h("div", { className: "aj-collapsed-line", onClick: props.onToggle }, headline) : null,
						counts.length > 0 ? h("div", { className: "aj-collapsed-meta" }, counts.join(" \u00b7 ")) : null,
					);
				}
				return h(
					"div",
					{ className: "aj-card " + cardClass },
					head,
					headline ? h("div", { className: "aj-headline" }, headline) : null,
					review.analysis ? h("div", { className: "aj-analysis" }, review.analysis) : null,
					block(t("panel.flaws"), flaws.length > 0
						? h("div", null, flaws.map(function (flaw, index) {
							return h("div", { key: "f" + index, className: "aj-li aj-sev-" + (flaw.severity || "medium") },
								h("span", { className: "aj-li-mark" }),
								h("span", null,
									h("span", { className: "aj-claim" }, flaw.claim),
									flaw.problem ? h("span", { className: "aj-why" }, " → " + flaw.problem) : null,
								),
							);
						}))
						: null),
					block(t("panel.omissions"), omissions.length > 0
						? h("div", null, omissions.map(function (item, index) {
							return h("div", { key: "o" + index, className: "aj-li" },
								h("span", { className: "aj-li-dash" }),
								h("span", null,
									h("span", { className: "aj-claim" }, item.point),
									item.why ? h("span", { className: "aj-why" }, " —— " + item.why) : null,
								),
							);
						}))
						: null),
					block(t("panel.risks"), risks.length > 0
						? h("div", null, risks.map(function (risk, index) {
							return h("div", { key: "r" + index, className: "aj-li aj-sev-" + (risk.severity || "medium") },
								h("span", { className: "aj-li-mark" }),
								h("span", null,
									h("span", { className: "aj-claim" }, risk.point),
									risk.why ? h("span", { className: "aj-why" }, " —— " + risk.why) : null,
								),
							);
						}))
						: null),
					block(t("panel.revision"), revision.length > 0 || legacyChanges.length > 0
						? h("div", null, revision.map(function (item, index) {
							return h("div", { key: "v" + index, className: "aj-step" },
								h("span", { className: "aj-step-no" }, String(index + 1)),
								h("span", null,
									h("div", { className: "aj-claim" }, item.step),
									item.detail ? h("div", { className: "aj-why" }, item.detail) : null,
								),
							);
						}))
						: legacyChanges.length > 0
							? h("div", null, legacyChanges.map(function (change, index) {
								return h("div", { key: "c" + index, className: "aj-li" }, h("span", { className: "aj-li-dot" }), h("span", null, change));
							}))
							: null),
					block(t("panel.alternative"), review.alternative ? h("div", { className: "aj-analysis" }, review.alternative) : null),
					block(t("panel.missing"), missing.length > 0
						? h("div", null, missing.map(function (item, index) {
							return h("div", { key: "m" + index, className: "aj-li aj-muted" }, h("span", { className: "aj-li-dash" }), h("span", null, item));
						}))
						: null),
					review.truncated ? h("div", { className: "aj-foot aj-warn" }, t("panel.truncated")) : null,
					review.effortNote ? h("div", { className: "aj-foot aj-warn" }, review.effortNote) : null,
					review.basisComplete === false
						? h("div", { className: "aj-foot aj-warn" }, t("panel.basisIncomplete"))
						: null,
					review.elapsedMs
						? h("div", { className: "aj-foot" }, t("panel.elapsed").replace("{s}", (review.elapsedMs / 1000).toFixed(1)) + (review.effort ? " · " + review.effort : ""))
						: null,
				);
			}

function Panel(props) {
				var t = props.t || function (key) {
					return (ZH[key] || key);
				};
				var [config, setConfig] = useState(null);
				var [sessionOn, setSessionOn] = useState(false);
				var [ask, setAsk] = useState(null);
				var [reviews, setReviews] = useState([]);
				var [running, setRunning] = useState(false);
				var [error, setError] = useState("");
				var [info, setInfo] = useState(null);
				var [activity, setActivity] = useState(null);
				var [status, setStatus] = useState(null);
				var [tick, setTick] = useState(0);
				var [efforts, setEfforts] = useState({ efforts: [] });
				var [openIds, setOpenIds] = useState(null);
				// 面板上的「复核」是「这一段做完了，帮我看看能不能收工」，默认按里程碑复核走
				var [milestone, setMilestone] = useState(true);
				var live = useLiveCatalog(true);
				var sessionId = resolveSessionId(props);
				var mounted = useRef(true);
				var topId = reviews.length > 0 ? reviews[0].id : "";
				var lastTop = useRef("");
				var openOf = function (id) {
					if (openIds === null) return id === topId;
					return openIds[id] === true;
				};
				var toggleCard = function (id) {
					setOpenIds(function (current) {
						var next = {};
						if (current) {
							Object.keys(current).forEach(function (key) {
								next[key] = current[key];
							});
						} else if (topId) {
							next[topId] = true;
						}
						next[id] = !next[id];
						return next;
					});
				};

				useEffect(function () {
					mounted.current = true;
					return function () {
						mounted.current = false;
					};
				}, []);

				// 来了一条新的裁决：只展开这一条，旧的历史自动折起来
				useEffect(function () {
					if (!topId || lastTop.current === topId) return;
					lastTop.current = topId;
					var only = {};
					only[topId] = true;
					setOpenIds(only);
				}, [topId]);

				var loadHistory = useCallback(function () {
					return apiGet("/reviews?limit=20" + (sessionId ? "&sessionId=" + encodeURIComponent(sessionId) : ""))
						.then(function (data) {
							if (mounted.current && data && Array.isArray(data.reviews)) setReviews(data.reviews);
						})
						.catch(function () {});
				}, [sessionId]);

				var loadInfo = useCallback(function () {
					return apiGet("/transcript" + (sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : ""))
						.then(function (data) {
							if (mounted.current && data && typeof data === "object") setInfo(data);
						})
						.catch(function () {});
				}, [sessionId]);

				var loadStatus = useCallback(function () {
					return apiGet("/status" + (sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : ""))
						.then(function (data) {
							if (!mounted.current || !data || typeof data !== "object") return;
							setStatus(data);
							if (data.metrics && data.metrics.last) setActivity(data.metrics.last);
						})
						.catch(function () {});
				}, [sessionId]);

				var loadConfig = useCallback(function () {
					return apiGet("/config")
						.then(function (data) {
							if (mounted.current && data && typeof data === "object") setConfig(data);
						})
						.catch(function () {});
				}, []);

				useEffect(function () {
					loadConfig();
					loadHistory();
					loadInfo();
					loadStatus();
				}, [loadConfig, loadHistory, loadInfo, loadStatus]);

				// 这个会话自己的开关（默认关），进来先读一次。
				useEffect(function () {
					if (!sessionId) { setSessionOn(false); setAsk(null); return; }
					apiGet("/session?sessionId=" + encodeURIComponent(sessionId))
						.then(function (data) {
							if (mounted.current && data && typeof data === "object") setSessionOn(data.enabled === true);
						})
						.catch(function () {});
					apiGet("/ask?sessionId=" + encodeURIComponent(sessionId))
						.then(function (data) {
							if (mounted.current && data && data.ask && data.ask.id && data.ask.paths) {
								setAsk({ id: data.ask.id, paths: data.ask.paths });
							}
						})
						.catch(function () {});
				}, [sessionId]);
				// 会话流水只在宿主内存里，切回来/刷新页面时靠这个轮询保持「已读取 N 条」是新的。
				useEffect(function () {
					var timer = setInterval(function () {
						loadInfo();
						loadStatus();
					}, 6000);
					return function () {
						clearInterval(timer);
					};
				}, [loadInfo]);

				useEffect(function () {
					if (!activity || activity.kind !== "start") return undefined;
					var timer = setInterval(function () {
						setTick(function (value) { return value + 1; });
					}, 500);
					return function () {
						clearInterval(timer);
					};
				}, [activity]);

				var provider = (config && config.provider) || "";
				var model = (config && config.model) || "";

				useEffect(function () {
					if (!provider || !model) {
						setEfforts({ efforts: [] });
						return undefined;
					}
					var cancelled = false;
					apiGet("/efforts?provider=" + encodeURIComponent(provider) + "&model=" + encodeURIComponent(model))
						.then(function (data) {
							if (!cancelled) setEfforts(data || { efforts: [] });
						})
						.catch(function () {
							if (!cancelled) setEfforts({ efforts: [] });
						});
					return function () {
						cancelled = true;
					};
				}, [provider, model, live.catalog && live.catalog.version]);

				useEffect(
					function () {
						var source = null;
						try {
							// 订阅时带上当前会话：宿主按会话投递，别的会话的裁决不会跑到这个面板里。
							source = new EventSource(API + "/events" + (sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : ""));
							source.addEventListener("session", function (event) {
								try {
									var flag = JSON.parse(event.data);
									if (flag && typeof flag.enabled === "boolean") setSessionOn(flag.enabled);
								} catch {}
							});
							// 辅助模型申请读工作目录外的文件：面板弹一条，用户点了才给。
							source.addEventListener("ask", function (event) {
								var payload = null;
								try { payload = JSON.parse(event.data); } catch { payload = null; }
								if (!payload || (payload.sessionId && payload.sessionId !== sessionId)) return;
								if (payload.kind === "ask-cleared") { setAsk(null); return; }
								if (payload.paths && payload.paths.length > 0 && payload.id) {
									setAsk({ id: payload.id, paths: payload.paths });
								}
							});
							source.addEventListener("review", function (event) {
								var payload = null;
								try {
									payload = JSON.parse(event.data);
								} catch {
									payload = null;
								}
								// 会话对不上的裁决一律不收：宁可这条不显示，也不能把别的会话的意见混进来。
								// 拿不到会话就一条都不收：宁可空着，也不把别的会话的裁决摆到这个面板里。
								if (!sessionId) return;
								if (payload && payload.sessionId && payload.sessionId !== sessionId) return;
								if (!payload || !payload.id) {
									loadHistory();
									return;
								}
								setReviews(function (previous) {
									if (previous.some(function (item) { return item.id === payload.id; })) return previous;
									return [payload].concat(previous).slice(0, 20);
								});
								loadInfo();
							});
							source.addEventListener("auto", function () {
								loadHistory();
							});
							source.addEventListener("auto-error", function (event) {
								var payload = null;
								try {
									payload = JSON.parse(event.data);
								} catch {
									payload = null;
								}
								if (payload && payload.message && mounted.current) setError(t("panel.autoError") + "：" + payload.message);
							});
							// 请求真正发出去的那一刻就亮灯：不用等结果回来才知道有没有生效。
							source.addEventListener("start", function (event) {
								var payload = null;
								try {
									payload = JSON.parse(event.data);
								} catch {
									payload = null;
								}
								// 别的会话在跑，不能把灯点亮在这个面板上。
								if (!sessionId) return;
								if (payload && payload.sessionId && payload.sessionId !== sessionId) return;
								if (payload && mounted.current) {
									setActivity(payload);
									setTick(0);
								}
								loadStatus();
							});
							source.addEventListener("done", function (event) {
								var payload = null;
								try {
									payload = JSON.parse(event.data);
								} catch {
									payload = null;
								}
								if (!sessionId) return;
								if (payload && payload.sessionId && payload.sessionId !== sessionId) return;
								if (payload && mounted.current) {
									setActivity(payload);
									loadStatus();
									loadHistory();
								}
							});
						} catch {
							source = null;
						}
						return function () {
							try {
								source && source.close();
							} catch {
								/* ignore */
							}
						};
					},
					[loadHistory, loadInfo, t],
				);

				var providers = (live.catalog && live.catalog.providers) || [];
				var models = useMemo(
					function () {
						var row = providers.filter(function (item) {
							return item.id === provider;
						})[0];
						return row ? row.models : [];
					},
					[providers, provider],
				);
				var effortOptions = (efforts && efforts.efforts) || [];
				var configured = Boolean(config && config.provider && config.model);

				/** 改一项就立刻落盘：侧边栏里不需要「保存」这个动作。 */
				function apply(changes) {
					var next = Object.assign({}, config || {}, changes);
					setConfig(next);
					setError("");
					apiPost("/config", next)
						.then(function (data) {
							if (mounted.current && data && typeof data === "object") setConfig(data);
						})
						.catch(function (cause) {
							if (mounted.current) setError(String((cause && cause.message) || cause));
							loadConfig();
						});
				}

				var decideAsk = function (approve) {
					if (!ask || !sessionId) return;
					apiPost("/ask", { sessionId: sessionId, id: ask.id, approve: approve === true })
						.then(function () { setAsk(null); if (approve) setError(""); })
						.catch(function (failure) {
							setError(String(failure && failure.message ? failure.message : failure));
						});
				};

				function toggleSession(event) {
					var next = event.target.checked === true;
					setSessionOn(next);
					if (!sessionId) {
						// 拿不到会话就别装成保存成功：翻回去，并把原因摆出来。
						setSessionOn(!next);
						setError(t("panel.noSession"));
						return;
					}
					apiPost("/session", { sessionId: sessionId, enabled: next })
						.then(function (data) {
							if (mounted.current && data && typeof data.enabled === "boolean") setSessionOn(data.enabled);
						})
						.catch(function (cause) {
							if (!mounted.current) return;
							setSessionOn(!next);
							setError(String((cause && cause.message) || cause));
						});
				}

				function run() {
					if (running) return;
					if (!sessionOn) { setError(t("panel.why.sessionOff")); return; }
					setRunning(true);
					setError("");
					apiPost("/review", { sessionId: sessionId, milestone: milestone })
						.then(function (data) {
							if (!mounted.current) return;
							if (data && data.review) {
								setReviews(function (previous) {
									if (previous.some(function (item) { return item.id === data.review.id; })) return previous;
									return [data.review].concat(previous).slice(0, 20);
								});
							}
						})
						.catch(function (cause) {
							if (!mounted.current) return;
							var message = String((cause && cause.message) || cause);
							setError(message === "session-off"
								? t("panel.why.sessionOff")
								: message.indexOf("no-transcript") >= 0 || message.indexOf("还没读到") >= 0
									? t("panel.noTranscript")
									: message);
						})
						.then(function () {
							if (mounted.current) setRunning(false);
						});
				}

				var readLines = info && info.lines ? info.lines : 0;
				var ready = Boolean(info && info.ready);
				var hasSession = sessionId !== "";
				var usageInfo = tokensOf(activity && activity.usage);
				var usageText = usageInfo
					? t("panel.usage").replace("{in}", String(usageInfo.input)).replace("{out}", String(usageInfo.output))
					: "";
				var requestText = !activity
					? t("panel.idle")
					: activity.kind === "start"
						? t("panel.requesting").replace("{s}", secOf(Date.now() - activity.at))
						: activity.ok === false
							? t("panel.lastError")
								.replace("{time}", clockOf(activity.at))
								.replace("{msg}", String(activity.message || "").slice(0, 120))
							: t("panel.lastDone")
								.replace("{time}", clockOf(activity.at))
								.replace("{s}", secOf(activity.elapsedMs))
								.replace("{verdict}", t("verdict." + (activity.verdict || "conditional")));
				var autoText = sessionOn
					? t("panel.autoOn").replace("{s}", String(config.autoMinSeconds || 45))
					: t("panel.autoOff");
				var blockedWhy = !hasSession
					? t("panel.why.noSession")
					: !sessionOn
						? t("panel.why.sessionOff")
						: !configured
							? t("panel.why.notConfigured")
							: !ready
								? t("panel.why.noTranscript")
								: running
									? t("panel.why.running")
									: "";

				var statusText = !hasSession
					? t("panel.noSession")
					: readLines === 0
						? t("panel.readEmpty")
						: t("panel.read").replace("{n}", String(readLines));

				return h(
					"div",
					{ className: "aj-panel" },
					h("div", { className: "aj-panel-head" },
						h("span", { className: "aj-chip" }, configured ? model.split("/").pop() : t("panel.notConfigured")),
						config && config.effort ? h("span", { className: "aj-chip aj-chip-soft" }, config.effort) : null,
						// 一眼看出这个面板绑的是哪个会话：免得把 A 会话的裁决当成 B 的。
						h("span", { className: "aj-chip aj-chip-soft", title: sessionId || "" }, sessionId ? "#" + sessionId.slice(0, 8) : "#?"),
						h("span", { className: "aj-grow" }),
						h("span", { className: live.live ? "aj-dot aj-dot-on" : "aj-dot aj-dot-off" }),
						h("button", { type: "button", className: "aj-btn aj-btn-ghost aj-btn-small", onClick: function () { loadHistory(); loadInfo(); live.reload().catch(function () {}); } }, t("panel.refresh")),
					),

					h("div", { className: "aj-block" },
						h("div", { className: "aj-block-title" }, t("panel.configTitle")),
						h("div", { className: "aj-grid" },
							h(Field, { label: t("settings.provider") },
								h("select", {
									className: "aj-input",
									value: provider,
									onChange: function (event) { apply({ provider: event.target.value, model: "", effort: "" }); },
								},
									h("option", { value: "" }, t("settings.pick.provider")),
									optionsWithSaved(providers, provider, t, function (row) { return row.name + " · " + row.models.length; }),
								),
							),
							h(Field, { label: t("settings.model") },
								h("select", {
									className: "aj-input",
									value: model,
									onChange: function (event) { apply({ model: event.target.value, effort: "" }); },
								},
									h("option", { value: "" }, t("settings.pick.model")),
									optionsWithSaved(models, model, t, function (row) { return row.name; }),
								),
							),
							h(Field, { label: t("settings.effort"), hint: effortOptions.length === 0 && model ? t("settings.effort.none") : undefined },
								h("select", {
									className: "aj-input",
									value: (config && config.effort) || "",
									onChange: function (event) { apply({ effort: event.target.value }); },
								},
									h("option", { value: "" }, t("settings.effort.none")),
									optionsWithSaved(effortOptions, (config && config.effort) || "", t, function (row) { return row.name; }),
								),
							),
						),
						h("div", { className: "aj-switch" },
							h("label", { className: "aj-check" },
								h("input", {
									type: "checkbox",
									checked: sessionOn,
									onChange: toggleSession,
								}),
								h("span", null, t("panel.auto")),
							),
							h("div", { className: "aj-hint" }, t("panel.autoHint")),
							h("label", { className: "aj-check" },
								h("input", {
									type: "checkbox",
									checked: Boolean(config && config.injectReview),
									onChange: function (event) { apply({ injectReview: event.target.checked }); },
								}),
								h("span", null, t("panel.inject")),
							),
							h("div", { className: "aj-hint" }, t("panel.injectHint")),
							h("label", { className: "aj-check" },
								h("input", {
									type: "checkbox",
									checked: Boolean(config && config.reworkOnIssue),
									onChange: function (event) { apply({ reworkOnIssue: event.target.checked }); },
								}),
								h("span", null, t("panel.rework")),
							),
							h("div", { className: "aj-hint" }, t("panel.reworkHint")),
						),
						h("div", { className: "aj-switch" },
							h("label", { className: "aj-check" },
								h("input", {
									type: "checkbox",
									checked: Boolean(config && config.readProjectFiles),
									onChange: function (event) { apply({ readProjectFiles: event.target.checked }); },
								}),
								h("span", null, t("panel.files")),
							),
							h("div", { className: "aj-hint" }, t("panel.filesHint")),
						),
					),

					h("div", { className: "aj-status" },
						h("span", { className: live.live ? "aj-dot aj-dot-on" : "aj-dot aj-dot-off" }),
						h("span", null, live.live ? t("settings.live") : t("settings.offline")),
						h("span", { className: "aj-muted" }, " · " + statusText),
					),

					// 请求状态：亮起来 = 请求真的发出去了；灰的 = 这个会话还没有请求
					h("div", { className: "aj-status" },
						h("span", {
							className:
								activity && activity.kind === "start"
									? "aj-dot aj-dot-run"
									: activity && activity.ok === false
										? "aj-dot aj-dot-off"
										: "aj-dot aj-dot-on",
						}),
						h("span", null, requestText),
					),
					usageText ? h("div", { className: "aj-muted" }, usageText) : null,
					h("div", { className: "aj-hint" }, autoText),
					status && status.metrics
						? h("div", { className: "aj-muted" },
							t("panel.requests")
								.replace("{n}", String(status.metrics.requests ?? 0))
								.replace("{f}", String(status.metrics.failures ?? 0)),
						)
						: null,
					blockedWhy ? h("div", { className: "aj-hint" }, t("panel.blocked").replace("{why}", blockedWhy)) : null,

					live.error || error ? h("div", { className: "aj-notice aj-notice-error" }, (live.error ? t("settings.error") + "：" + live.error : error)) : null,
					!configured ? h("div", { className: "aj-notice" }, t("panel.pickFirst")) : null,

					h("div", { className: "aj-actions" },
						h("button", { type: "button", className: "aj-btn aj-btn-primary", disabled: running || !configured || !ready || !hasSession || !sessionOn, onClick: run },
							running ? t("panel.running") : t("panel.run"),
						),
						h(
							"label",
							{ className: "aj-check" },
							h("input", {
								type: "checkbox",
								checked: milestone,
								onChange: function (event) { setMilestone(event.target.checked); },
							}),
							h("span", null, t("panel.milestone")),
						),
						!hasSession ? h("span", { className: "aj-hint" }, t("panel.noSession")) : null,
				ready || !configured || !hasSession ? null : h("span", { className: "aj-hint" }, t("panel.readHint")),
					),

					ask && ask.paths && ask.paths.length > 0
						? h("div", { className: "aj-ask" },
							h("div", { className: "aj-ask-title" }, t("panel.askTitle")),
							h("div", { className: "aj-ask-paths" }, ask.paths.map(function (path, index) {
								return h("code", { key: index, className: "aj-ask-path" }, path);
							})),
							h("div", { className: "aj-ask-actions" },
								h("button", { type: "button", className: "aj-ask-btn aj-ask-ok", onClick: function () { decideAsk(true); } }, t("panel.askApprove")),
								h("button", { type: "button", className: "aj-ask-btn", onClick: function () { decideAsk(false); } }, t("panel.askDeny")),
							),
							h("div", { className: "aj-hint" }, t("panel.askHint")),
						)
						: null,

					reviews.length === 0
						? h("div", { className: "aj-notice" }, t("panel.empty"))
						: h(
							"div",
							{ className: "aj-list" },
							h(
								"div",
								{ className: "aj-list-title" },
								h("span", null, t("panel.history")),
								h(
									"span",
									{ className: "aj-list-actions" },
									h("button", {
										type: "button",
										className: "aj-link",
										onClick: function () {
											var all = {};
											reviews.forEach(function (review) {
												all[review.id] = true;
											});
											setOpenIds(all);
										},
									}, t("panel.expandAll")),
									h("button", {
										type: "button",
										className: "aj-link",
										onClick: function () {
											setOpenIds({});
										},
									}, t("panel.collapseAll")),
								),
							),
							reviews.map(function (review) {
								return h(ReviewCard, {
									key: review.id,
									review: review,
									t: t,
									open: openOf(review.id),
									onToggle: function () {
										toggleCard(review.id);
									},
								});
							}),
						),
				);
			}
			function TabTitle() {
				return h("span", { className: "aj-tab-title" }, "辅助裁决");
			}

			/* ───────────────────────── 样式 ───────────────────────── */

			var CSS = [
				".aj-section{display:flex;flex-direction:column;gap:12px;padding:4px 0 8px;font-size:13px;color:var(--dsw-alias-label-primary,#1b1c20)}",
				".aj-section-head{display:flex;align-items:flex-start;gap:12px}",
				".aj-section-title{font-size:14px;font-weight:600;line-height:1.5}",
				".aj-section-desc{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5f6368);margin-top:2px}",
				".aj-grow{flex:1 1 auto}",
				".aj-status{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,#5f6368);flex-wrap:wrap}",
				".aj-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#9aa0a6);flex:0 0 auto}",
				".aj-dot-on{background:var(--dsw-alias-state-success-primary,#12a150)}",
				".aj-dot-run{background:var(--dsw-alias-state-business-primary,#2563eb);animation:aj-pulse 1s ease-in-out infinite}",
				"@keyframes aj-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.7)}}",
				".aj-dot-off{background:var(--dsw-alias-state-warning-primary,#d97706)}",
				".aj-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}",
				".aj-grid-3{grid-template-columns:repeat(3,minmax(0,1fr))}",
				".aj-field{display:flex;flex-direction:column;gap:4px;min-width:0}",
				".aj-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#5f6368)}",
				".aj-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}",
				".aj-input{width:100%;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.14));background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit;font-size:13px;outline:none}",
				".aj-input:focus{border-color:var(--dsw-alias-state-business-primary,#4d93f8)}",
				".aj-textarea{resize:vertical;line-height:1.5;font-family:inherit}",
				".aj-textarea-sm{font-size:12px}",
				".aj-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
				".aj-btn{padding:6px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.14));background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit;font-size:13px;cursor:pointer;line-height:1.4}",
				".aj-btn:hover:not(:disabled){background:var(--dsw-alias-bg-l1,rgba(0,0,0,.04))}",
				".aj-btn:disabled{opacity:.5;cursor:default}",
				".aj-btn-primary{background:var(--dsw-alias-state-business-primary,#4d93f8);border-color:transparent;color:#fff}",
				".aj-btn-primary:hover:not(:disabled){filter:brightness(1.05);background:var(--dsw-alias-state-business-primary,#4d93f8)}",
				".aj-btn-ghost{background:transparent}",
				".aj-btn-small{padding:3px 8px;font-size:12px}",
				".aj-muted{color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px}",
				".aj-notice{padding:8px 10px;border-radius:6px;background:var(--dsw-alias-bg-l1,rgba(0,0,0,.04));font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5f6368)}",
				".aj-notice-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 10%,transparent);color:var(--dsw-alias-state-error-primary,#e5484d)}",
				".aj-error-text{font-size:12px;color:var(--dsw-alias-state-error-primary,#e5484d);line-height:1.5}",
				".aj-panel{display:flex;flex-direction:column;gap:8px;padding:10px;height:100%;box-sizing:border-box;overflow:auto;font-size:13px}",
				".aj-panel-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
				".aj-chip{font-size:11px;padding:2px 7px;border-radius:999px;background:var(--dsw-alias-bg-l1,rgba(0,0,0,.05));color:var(--dsw-alias-label-secondary,#5f6368);max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".aj-chip-soft{background:transparent;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.14))}",
				".aj-block{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-base,#fff)}",
				".aj-block-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#5f6368);letter-spacing:.02em}",
				".aj-switch{display:flex;flex-direction:column;gap:3px;padding-top:2px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.1))}",
				".aj-check{display:flex;align-items:center;gap:7px;font-size:13px;cursor:pointer;user-select:none}",
				".aj-check input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-state-business-primary,#4d93f8);cursor:pointer}",
				".aj-list{display:flex;flex-direction:column;gap:8px;margin-top:2px}",
				".aj-list-title{font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary,#9aa0a6);text-transform:uppercase}",
				".aj-card{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-left-width:3px;border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-base,#fff);display:flex;flex-direction:column;gap:6px}",
				".aj-v-agree{border-left-color:var(--dsw-alias-state-success-primary,#12a150)}",
				".aj-v-conditional{border-left-color:var(--dsw-alias-state-business-primary,#4d93f8)}",
				".aj-v-pause{border-left-color:var(--dsw-alias-state-warning-primary,#d97706)}",
				".aj-v-oppose{border-left-color:var(--dsw-alias-state-error-primary,#e5484d)}",
				".aj-v-unknown{border-left-color:var(--dsw-alias-border-l2,#c9c9c9)}",
				".aj-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
				".aj-card-toggle{cursor:pointer;user-select:none}",
				".aj-caret{font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary,#9aa0a6);width:10px;flex:none}",
				".aj-collapsed{padding-bottom:8px}",
				".aj-collapsed-line{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#5f6368);overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;cursor:pointer}",
				".aj-collapsed-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}",
				".aj-list-title{display:flex;align-items:center;justify-content:space-between;gap:8px}",
				".aj-ask{border:1px solid #f0c36d;background:#fff8e6;border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}",
				".aj-ask-title{font-size:12px;font-weight:600;color:#8a5a00}",
				".aj-ask-paths{display:flex;flex-wrap:wrap;gap:6px}",
				".aj-ask-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;background:#fff;border:1px solid #e5d9b8;border-radius:4px;padding:2px 6px;word-break:break-all}",
				".aj-ask-actions{display:flex;gap:8px}",
				".aj-ask-btn{border:1px solid var(--dsw-alias-border-l1,#dadce0);background:transparent;color:inherit;border-radius:6px;padding:6px 14px;font-size:12px;cursor:pointer}",
				".aj-ask-ok{background:var(--dsw-alias-state-business-primary,#1a73e8);border-color:transparent;color:#fff}",
				"body[data-ds-dark-theme] .aj-ask{border-color:#5c4a1a;background:#2a2416}",
				"body[data-ds-dark-theme] .aj-ask-title{color:#f2c96b}",
				"body[data-ds-dark-theme] .aj-ask-path{background:#1c1a12;border-color:#4a4225}",
				".aj-list-actions{display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;font-weight:400}",
				".aj-link{background:none;border:0;padding:0;font:inherit;color:var(--dsw-alias-state-business-primary,#4d93f8);cursor:pointer}",
				".aj-link:hover{text-decoration:underline}",
				".aj-badge{font-size:11px;font-weight:600;padding:2px 7px;border-radius:999px;background:var(--dsw-alias-bg-l1,rgba(0,0,0,.05))}",
				".aj-v-agree .aj-badge{color:var(--dsw-alias-state-success-primary,#12a150)}",
				".aj-v-conditional .aj-badge{color:var(--dsw-alias-state-business-primary,#4d93f8)}",
				".aj-v-pause .aj-badge{color:var(--dsw-alias-state-warning-primary,#d97706)}",
				".aj-v-oppose .aj-badge{color:var(--dsw-alias-state-error-primary,#e5484d)}",
				".aj-summary{font-size:13px;line-height:1.6}",
				".aj-block{display:flex;flex-direction:column;gap:3px}",
				".aj-block-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#5f6368)}",
				".aj-li{display:flex;gap:6px;font-size:12px;line-height:1.55}",
				".aj-li-mark{flex:0 0 auto;width:4px;height:4px;margin-top:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#9aa0a6)}",
				".aj-li-dot{flex:0 0 auto;width:4px;height:4px;margin-top:7px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#4d93f8)}",
				".aj-li-dash{flex:0 0 auto;color:var(--dsw-alias-label-tertiary,#9aa0a6)}",
				".aj-sev-high .aj-li-mark{background:var(--dsw-alias-state-error-primary,#e5484d)}",
				".aj-sev-medium .aj-li-mark{background:var(--dsw-alias-state-warning-primary,#d97706)}",
				".aj-headline{font-size:13px;font-weight:600;line-height:1.5;margin:2px 0 6px}",
				".aj-analysis{font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary,#1f2329);margin:0 0 8px;opacity:.92}",
				".aj-claim{font-weight:500}",
				".aj-why{color:var(--dsw-alias-label-secondary,#5b6572)}",
				".aj-step{display:flex;gap:6px;align-items:flex-start;margin:5px 0}",
				".aj-step-no{flex:0 0 auto;width:16px;height:16px;line-height:16px;text-align:center;border-radius:50%;font-size:10px;background:var(--dsw-alias-state-business-primary,#1f6feb);color:#fff}",
				".aj-foot{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}",
				".aj-warn{color:var(--dsw-alias-state-warning-primary,#d97706)}",
				".aj-tab-title{font-size:12px;font-weight:500}",
				"body[data-ds-dark-theme] .aj-input,body[data-ds-dark-theme] .aj-btn,body[data-ds-dark-theme] .aj-card{background:var(--dsw-alias-bg-base,#23252b)}",
			].join("\n");

			function injectStyle() {
				if (typeof document === "undefined") return function () {};
				var element = document.createElement("style");
				element.setAttribute("data-plugin-css", "dsh-aux-judge");
				element.textContent = CSS;
				document.head.appendChild(element);
				return function () {
					try {
						element.remove();
					} catch {
						/* ignore */
					}
				};
			}

			var Icon = function () {
				return h(
					"svg",
					{ width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
					h("path", { d: "M8 1.8 14.2 5v6L8 14.2 1.8 11V5L8 1.8Z", stroke: "currentColor", strokeWidth: 1.3, strokeLinejoin: "round" }),
					h("path", { d: "M5.4 8.2 7.2 10l3.4-3.6", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" }),
				);
			};

			/* ───────────────────────── 注册 ───────────────────────── */

			function apply(ctx) {
				ROOT_CTX = ctx;
				ctx.effect(function () {
					return ctx.locale.register(NS, { zh: ZH, en: EN });
				}, "dsh-aux-judge: locale");

				ctx.effect(injectStyle, "dsh-aux-judge: style");

				var t = ctx.locale.bind(NS);
				var bound = {
					zh: ZH,
					en: EN,
					t: function (key) {
						var value = t(key);
						return value === undefined || value === null || value === "" ? ZH[key] || key : value;
					},
				};

				try {
					ctx.slots.inject("settings.section", function () {
						return ctx.slots.register(
							{
								name: "settings.section",
								id: KEY,
								order: 6,
								label: function () {
									return bound.t("settings.title");
								},
								locale: NS,
								inject: function () {
									return bound;
								},
							},
							SettingsSection,
						);
					});
				} catch {
					/* 设置页挂不上不影响右侧栏 */
				}

				ctx.inject(["sidebarRightTabs"], function (scope) {
					try {
						var tabs = scope.sidebarRightTabs;
						if (!tabs || typeof tabs.register !== "function") return;

						scope.effect(function () {
							return tabs.register({
								id: KEY,
								kind: KEY,
								title: function () {
									return bound.t("tab.title");
								},
								guide: [
									{
										id: KEY,
										order: 20,
										title: function () {
											return bound.t("tab.title");
										},
										description: function () {
											return bound.t("tab.guide");
										},
										icon: Icon,
									},
								],
							});
						}, "dsh-aux-judge: right tab");

						scope.slots.inject("sidebar.right.pane.tab", function () {
							return scope.slots.register(
								{ name: "sidebar.right.pane.tab", key: KEY, locale: NS },
								function (props) {
									return h(Panel, Object.assign({}, props, { t: bound.t, host: "sidebar" }));
								},
							);
						});

						scope.slots.inject("sidebar.right.pane.tab.title", function () {
							return scope.slots.register({ name: "sidebar.right.pane.tab.title", key: KEY }, TabTitle);
						});
					} catch {
						/* 右侧栏不可用时保持安静 */
					}
				});
			}

			exports.apply = apply;
			exports.inject = ["slots", "locale"];
			return module.exports;
		},
	});
})();