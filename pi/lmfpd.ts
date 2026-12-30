import type { Api, Model as PiModel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext as Context } from "@earendil-works/pi-coding-agent";
import { CancellableLoader, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";

type Model = PiModel<Api>;
const protocols: Record<string, string> = {
	"openai-completions": "chatcompletion",
	"openai-responses": "responses",
	"anthropic-messages": "message",
	"google-generative-ai": "gemini",
};
const help = [
	"/lmfpd  选择渠道和模型",
	"/lmfpd 渠道  从该渠道多选",
	"/lmfpd 渠道 模型ID [模型ID ...]  可用空格或逗号分隔",
	"/lmfpd current  检测当前模型",
	"仅支持标准 API Key 接口。使用本机 bunx 缓存，安装或更新请运行 bunx lmfpd@latest --help。",
].join("\n");

function pickModels(ctx: Context, provider: string, models: Model[]) {
	return ctx.ui.custom<Model[]>((tui, theme, _kb, done) => {
		const marked = new Set<Model>();
		let index = Math.max(0, models.findIndex(m => m.id === ctx.model?.id && m.provider === ctx.model.provider));
		return {
			invalidate() {},
			handleInput(data: string) {
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return done([]);
				if (matchesKey(data, "enter")) return done(marked.size ? [...marked] : [models[index]]);
				if (matchesKey(data, "up")) index = (index + models.length - 1) % models.length;
				if (matchesKey(data, "down")) index = (index + 1) % models.length;
				if (matchesKey(data, "space")) {
					const model = models[index];
					if (!marked.delete(model)) marked.add(model);
				}
				tui.requestRender();
			},
			render(width: number) {
				const start = Math.max(0, Math.min(index - 5, models.length - 10));
				const lines = [theme.fg("accent", `lmfpd · ${provider} · ${index + 1}/${models.length} · 已选 ${marked.size}`)];
				for (let i = start; i < Math.min(start + 10, models.length); i++) {
					const m = models[i];
					const text = `${i === index ? ">" : " "} [${marked.has(m) ? "x" : " "}] ${m.id}`;
					lines.push(i === index ? theme.fg("accent", text) : text);
				}
				lines.push(theme.fg("muted", "↑↓ 移动 · 空格多选 · 回车继续（未勾选时选当前行）· Esc 取消"));
				return lines.map(line => truncateToWidth(line, width));
			},
		};
	});
}

async function targets(args: string, ctx: Context) {
	const all = ctx.modelRegistry.getAvailable();
	const [name, ...ids] = args.split(/[\s,，]+/).filter(Boolean);
	if (name === "current" && !ids.length) {
		if (!ctx.model) throw new Error("当前会话没有模型");
		return [ctx.model];
	}
	const providers = [...new Set(all.map(m => m.provider))];
	if (!providers.length) throw new Error("Pi 没有可用的渠道，请先配置认证");
	const provider = name ?? await ctx.ui.select("lmfpd · 选择渠道", providers);
	if (!provider) return [];
	const models = all.filter(m => m.provider === provider);
	if (!models.length) throw new Error(`渠道不可用。可选渠道有 ${providers.join("、")}`);
	if (!ids.length) return pickModels(ctx, provider, models);
	return [...new Set(ids)].map(id => {
		const model = models.find(m => m.id === id);
		if (!model) throw new Error(`${provider} 没有模型 ${id}。用 /lmfpd ${provider} 查看列表。`);
		return model;
	});
}

interface Report {
	schema: string;
	rounds: { samples: { state: string; error?: string }[]; error?: string }[];
	analysis?: { results: { display_name: string }[]; probability_status: string; probability?: number; decision: string };
}

function summarize(output: string, key: string) {
	const report: Report = JSON.parse(output);
	if (report.schema !== "fpd-detection-v1") throw new Error("未知的 lmfpd 报告格式");
	const round = report.rounds[0];
	const a = report.analysis;
	const valid = round.samples.filter(s => s.state === "complete" || s.state === "truncated").length;
	const clean = (s: string) => stripVTControlCharacters(s.replaceAll(key, "[隐藏]")).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 160);
	if (!a?.results.length) {
		const reason = a?.decision === "not_model" ? "回复不符合模型样本特征" : round.samples.find(s => s.error)?.error ?? round.error ?? "无有效样本";
		return `未评分 · ${clean(reason)}`;
	}
	const confidence = a.probability_status === "reference_calibrated" && typeof a.probability === "number"
		? `首位置信度 ${(100 * a.probability).toFixed(1)}%` : "无置信度";
	return `${a.results.slice(0, 3).map(r => clean(r.display_name)).join(" > ")} · ${valid}/${round.samples.length} 有效 · ${confidence}`;
}

// All arguments are constants. In particular, no model ID, URL or key is interpolated into cmd.exe.
function detect(model: Model, api: string, key: string, url: string, count: number, signal: AbortSignal) {
	const windows = process.platform === "win32";
	const args = ["--no-install", "lmfpd@latest", "--json", "--api", api, "--count", String(count), "--retries", "0"];
	const env: NodeJS.ProcessEnv = { MODEL: model.id, BASE_URL: url, API_KEY: key };
	for (const name of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const child = spawn(windows ? "cmd.exe" : "bunx", windows ? ["/d", "/c", "bunx", ...args] : args, {
		cwd: homedir(), env, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "", stderr = "";
	child.stdout.setEncoding("utf8").on("data", text => { stdout += text; });
	child.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-2048); });
	const stop = () => {
		if (!child.pid || child.exitCode !== null) return;
		if (windows) execFile("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
		else {
			try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") reject(e); }
		}
	};
	const timer = setTimeout(() => { stop(); reject(new Error("检测超过 5 分钟")); }, 300_000);
	signal.addEventListener("abort", stop, { once: true });
	child.on("error", () => reject(new Error("无法启动 bunx，请检查 Bun 安装")));
	child.on("close", code => {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		if (signal.aborted) return resolve("已取消");
		// lmfpd also emits a report when a round failed (exit 1).
		if (!stdout.trim()) {
			const error = stripVTControlCharacters(stderr.replaceAll(key, "[隐藏]")).trim().slice(0, 180);
			return reject(new Error(`bunx 退出 ${code} · ${error || "没有输出"}。请运行 bunx lmfpd@latest --help 检查缓存。`));
		}
		try { resolve(summarize(stdout, key)); }
		catch { reject(new Error("lmfpd 返回了无法识别的报告")); }
	});
	return promise;
}

async function run(ctx: Context, models: Model[], count: number, loader: CancellableLoader) {
	const lines = [`lmfpd · ${models[0].provider} · 候选按相似度排序，结果仅供参考`];
	for (const [i, model] of models.entries()) {
		if (loader.aborted) break;
		loader.setMessage(`lmfpd · ${i + 1}/${models.length} · ${model.id} · Esc 停止`);
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (loader.aborted) break;
		if (!auth.ok || !auth.apiKey) {
			lines.push(`${model.id} · 缺少可用的 API Key`);
			continue;
		}
		if (Object.keys(auth.headers ?? {}).length || Object.keys(model.headers ?? {}).length) {
			lines.push(`${model.id} · lmfpd 不支持该模型的自定义请求头`);
			continue;
		}
		try {
			const result = await detect(model, protocols[model.api], auth.apiKey, auth.baseUrl || model.baseUrl, count, loader.signal);
			lines.push(`${model.id} → ${result}`);
		} catch (error) {
			lines.push(`${model.id} · ${(error as Error).message}`);
		}
	}
	if (loader.aborted) lines.push("已停止检测");
	return lines.join("\n");
}

export default function lmfpd(pi: ExtensionAPI) {
	pi.registerCommand("lmfpd", {
		description: "检测指定渠道的模型指纹，支持多选。/lmfpd help 查看用法",
		async handler(args, ctx) {
			if (ctx.mode !== "tui" || ["help", "--help", "-h"].includes(args.trim())) return ctx.ui.notify(help, "info");
			try {
				const models = await targets(args, ctx);
				if (!models.length) return;
				for (const m of models) {
					if (!Object.hasOwn(protocols, m.api)) throw new Error(`${m.id} · 不支持 ${m.api}`);
					if (ctx.modelRegistry.isUsingOAuth(m)) throw new Error(`${m.id} · 不支持 OAuth 认证`);
					if (m.id.includes(",")) throw new Error("lmfpd 不支持 ID 中含逗号的模型");
				}
				const modes = [`标准 · 每模型 3 个样本，共 ${models.length * 3} 次请求`, `快速 · 每模型 1 个样本，共 ${models.length} 次请求，无置信度`];
				const mode = await ctx.ui.select(`${models[0].provider} · ${models.map(m => m.id).join("、")}\n将通过本机 lmfpd 请求渠道，可能计费。Esc 取消`, modes);
				if (!mode) return;
				const report = await ctx.ui.custom<string>((tui, theme, _kb, done) => {
					const loader = new CancellableLoader(tui, s => theme.fg("accent", s), s => theme.fg("muted", s));
					run(ctx, models, mode === modes[0] ? 3 : 1, loader).then(done, () => done("检测中断，请检查 Pi 渠道认证"));
					return loader;
				});
				ctx.ui.notify(report, "info");
			} catch (error) {
				ctx.ui.notify((error as Error).message, "error");
			}
		},
	});
}
