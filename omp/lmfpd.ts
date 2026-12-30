import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Model } from "@oh-my-pi/pi-catalog";
import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

const formats: Record<string, string> = {
  "openai-completions": "chatcompletion",
  "openai-responses": "responses",
  "anthropic-messages": "message",
  "google-generative-ai": "gemini",
};
const usage = [
  "/lmfpd  选择渠道和模型",
  "/lmfpd current  检测当前模型",
  "/lmfpd 渠道  选择一个或多个模型",
  "/lmfpd 渠道 模型ID [模型ID ...]  用空格或逗号分隔",
  "使用缓存中的 lmfpd。安装或更新请运行 bunx lmfpd@latest --help。",
].join("\n");

async function choose(ctx: ExtensionContext, args: string): Promise<Model[]> {
  const [name, ...ids] = args.split(/[\s,，]+/).filter(Boolean);
  if (name === "current" && !ids.length) {
    if (!ctx.model) throw new Error("当前会话没有模型");
    return [ctx.model];
  }
  const available = ctx.modelRegistry.getAvailable();
  const providers = [...new Set(available.map(m => m.provider))];
  if (!providers.length) throw new Error("OMP 没有可用渠道，请先配置认证");
  const provider = name ?? await ctx.ui.select("lmfpd · 选择渠道", providers, {
    initialIndex: Math.max(0, providers.findIndex(p => p === ctx.model?.provider)),
  });
  if (!provider) return [];
  const models = available.filter(m => m.provider === provider);
  if (!models.length) throw new Error(`渠道不可用。可选渠道有 ${providers.join("、")}`);
  if (ids.length) {
    return [...new Set(ids)].map(id => {
      const model = models.find(m => m.id === id);
      if (!model) throw new Error(`${provider} 没有模型 ${id}。用 /lmfpd ${provider} 查看列表。`);
      return model;
    });
  }
  // Bound the native dialog height even on Tern surfaces without scrolling.
  const pageSize = 6;
  const selected = new Set<Model>();
  let matches = models;
  let page = 0;
  let cursor = 0;
  let query = "";
  while (true) {
    const start = page * pageSize;
    const rows = matches.slice(start, start + pageSize);
    const pages = Math.ceil(matches.length / pageSize);
    const labels = rows.map(m => `${selected.has(m) ? "[x]" : "[ ]"} ${m.id}`);
    const next = "下一页 →";
    const prev = "← 上一页";
    const search = "搜索模型 ID";
    const clear = "清除搜索";
    const finish = `继续检测 · 已选 ${selected.size} 个`;
    const options = [...labels];
    if (page + 1 < pages) options.push(next);
    if (page > 0) options.push(prev);
    options.push(search);
    if (query) options.push(clear);
    if (selected.size) options.push(finish);
    const title = `${provider} · ${matches.length} 个模型 · ${page + 1}/${pages} 页 · 已选 ${selected.size}`;
    const choice = await ctx.ui.select(title, options, {
      initialIndex: cursor,
      helpText: "回车切换勾选 · 翻页保留选择 · Esc 取消",
    });
    if (choice === undefined) return [];
    if (choice === finish) return models.filter(m => selected.has(m));
    if (choice === next || choice === prev) {
      page += choice === next ? 1 : -1;
      cursor = 0;
    } else if (choice === search || choice === clear) {
      const term = choice === clear ? "" : await ctx.ui.input("搜索模型 ID · 留空显示全部", query);
      if (term === undefined) continue;
      const filter = term.trim().toLowerCase();
      const found = filter ? models.filter(m => m.id.toLowerCase().includes(filter)) : models;
      if (!found.length) {
        ctx.ui.notify("没有匹配的模型，已保留原列表", "warning");
        continue;
      }
      query = filter;
      matches = found;
      page = cursor = 0;
    } else {
      cursor = labels.indexOf(choice);
      const model = rows[cursor];
      if (!selected.delete(model)) selected.add(model);
    }
  }
}

interface Report {
  schema: string;
  rounds: { samples: { state: string; error?: string }[]; error?: string }[];
  analysis?: { decision: string; probability_status: string; probability?: number; results: { display_name: string }[] };
}

function summarize(json: string, key: string) {
  const report: Report = JSON.parse(json);
  if (report.schema !== "fpd-detection-v1") throw new Error("lmfpd 报告版本不匹配");
  const round = report.rounds[0];
  const a = report.analysis;
  const valid = round.samples.filter(s => s.state === "complete" || s.state === "truncated").length;
  if (!a?.results.length) {
    if (a?.decision === "not_model") return "未评分 · 回复不符合模型样本特征";
    const error = round.samples.find(s => s.error)?.error ?? round.error ?? "无有效样本";
    return `未评分 · ${stripVTControlCharacters(error.replaceAll(key, "[隐藏]")).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 150)}`;
  }
  const confidence = a.probability_status === "reference_calibrated" && typeof a.probability === "number"
    ? `首位置信度 ${(a.probability * 100).toFixed(1)}%` : "无置信度";
  return `${a.results.slice(0, 3).map(r => r.display_name).join(" > ")} · ${valid}/${round.samples.length} 有效 · ${confidence}`;
}

class Progress {
  readonly started = Date.now();
  readonly samples: string[];
  stage = "正在读取渠道认证";
  constructor(readonly count: number) {
    this.samples = Array(count).fill("等待启动");
  }

  update(line: string) {
    const match = /^\[1\/1\] Sample ([1-3]): (Complete|Capped|Failed|Cancelled) \((\d+\/\d+)\)((?: · (?:TTFT [\d.]+ ?(?:ms|s)|≈?\d+ tok\/s))*)/.exec(line);
    if (!match) return;
    const labels: Record<string, string> = { Complete: "完成", Capped: "已达上限", Failed: "失败", Cancelled: "已取消" };
    this.samples[Number(match[1]) - 1] = `${labels[match[2]]} · ${match[3]}${match[4].replace("TTFT", "首字延迟")}`;
    const finished = this.samples.filter(s => s !== "等待结果").length;
    this.stage = finished === this.count ? "正在汇总指纹排名" : `已返回 ${finished}/${this.count} 个样本`;
  }
}

async function detect(model: Model, key: string, progress: Progress, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "omp-lmfpd-"));
  try {
    if (signal.aborted) return "已取消";
    return await collect(model, key, progress, signal, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Use a private working directory so only fixed arguments reach cmd.exe.
async function collect(model: Model, key: string, progress: Progress, signal: AbortSignal, dir: string) {
  const windows = process.platform === "win32";
  const args = ["--no-install", "lmfpd@latest", "--output", "report.json", "--api", formats[model.api], "--count", String(progress.count), "--retries", "0"];
  const env: NodeJS.ProcessEnv = { API_KEY: key, MODEL: model.requestModelId ?? model.id, BASE_URL: model.baseUrl };
  for (const name of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const child = spawn(windows ? "cmd.exe" : "bunx", windows ? ["/d", "/c", "bunx", ...args] : args, {
    cwd: dir, env, windowsHide: true, detached: !windows, stdio: ["ignore", "ignore", "pipe"],
  });
  progress.stage = "正在采样 · 等待首个结果";
  progress.samples.fill("等待结果");
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  lines.on("line", line => progress.update(line));
  const { promise, resolve, reject } = Promise.withResolvers<number | null>();
  const stop = () => {
    if (!child.pid || child.exitCode !== null) return;
    if (windows) {
      execFile("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, error => {
        if (error && child.exitCode === null) child.kill();
      });
    } else {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error); }
    }
  };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; stop(); }, 300_000);
  signal.addEventListener("abort", stop, { once: true });
  child.once("error", () => reject(new Error("无法启动 bunx，请检查 Bun 安装")));
  child.once("close", resolve);
  const code = await promise.finally(() => {
    clearTimeout(timer);
    lines.close();
    signal.removeEventListener("abort", stop);
  });
  if (signal.aborted) return "已取消";
  if (timedOut) return "单模型检测超时（5 分钟）";
  // Exit 1 can still carry a complete report with failed samples.
  try {
    return summarize(await readFile(join(dir, "report.json"), "utf8"), key);
  } catch {
    return `未能读取检测报告（退出码 ${code}），请运行 bunx lmfpd@latest --help 检查安装`;
  }
}

async function testModel(ctx: ExtensionContext, m: Model, progress: Progress, signal: AbortSignal) {
  const registry = ctx.modelRegistry;
  let key, headers;
  try {
    key = await registry.getApiKey(m, ctx.sessionManager.getSessionId(), { signal });
    if (!key || key === "N/A") return "缺少可用的 API Key";
    headers = await registry.resolveModelHeaders(m, signal);
  } catch {
    return "无法解析 OMP 渠道认证，请检查渠道配置";
  }
  // OMP's authHeader option derives this same header from the provider key.
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === "authorization" && value === `Bearer ${key}` && formats[m.api] !== "message" && formats[m.api] !== "gemini") continue;
    return "lmfpd 无法复用该渠道的自定义请求头";
  }
  if (signal.aborted) return "已取消";
  return detect(m, key, progress, signal);
}

async function run(ctx: ExtensionContext, args: string) {
  if (ctx.mode !== "tui" || ["help", "-h", "--help"].includes(args.trim())) return ctx.ui.notify(usage, "info");
  const models = await choose(ctx, args);
  if (!models.length) return;
  for (const m of models) {
    if (!Object.hasOwn(formats, m.api)) throw new Error(`${m.id} · 不支持 ${m.api}`);
    if (ctx.modelRegistry.isUsingOAuth(m)) throw new Error(`${m.id} · 不支持 OAuth 认证`);
    if ((m.requestModelId ?? m.id).includes(",")) throw new Error("lmfpd 不支持含逗号的模型 ID");
  }
  const modes = [`标准 · 每模型 3 个样本，共 ${models.length * 3} 次请求`, `快速 · 每模型 1 个样本，共 ${models.length} 次请求，无置信度`];
  const provider = models[0].provider;
  const names = models.slice(0, 3).map(m => m.id).join("、");
  const summary = models.length > 3 ? `${names} 等 ${models.length} 个模型` : names;
  const choice = await ctx.ui.select(`${provider} · ${summary} · 可能计费`, modes);
  if (!choice) return;
  const results: string[] = [];
  for (const [i, model] of models.entries()) {
    const progress = new Progress(choice === modes[0] ? 3 : 1);
    const work = new AbortController();
    const dialog = new AbortController();
    const title = `lmfpd · ${i + 1}/${models.length} · ${provider}/${model.id}`;
    const repaint = () => {
      const seconds = Math.floor((Date.now() - progress.started) / 1000);
      ctx.ui.setWidget("lmfpd", [
        `${title} · ${seconds}s`,
        `${formats[model.api]} · ${progress.stage}`,
        ...progress.samples.map((status, j) => `样本 ${j + 1}  ${status}`),
      ]);
    };
    repaint();
    const timer = setInterval(repaint, 500);
    const cancel = ctx.ui.select(title, ["停止检测"], { signal: dialog.signal })
      .then(() => { if (!dialog.signal.aborted) work.abort(); });
    let result: string;
    try {
      result = await testModel(ctx, model, progress, work.signal);
    } catch {
      result = "检测进程异常，请检查 Bun 和临时目录";
    } finally {
      clearInterval(timer);
      ctx.ui.setWidget("lmfpd", undefined);
      dialog.abort();
      await cancel;
    }
    if (work.signal.aborted) {
      results.push("已停止检测");
      break;
    }
    const details = progress.samples.flatMap((s, j) => s.includes("/") ? [`  样本 ${j + 1}  ${s}`] : []);
    results.push(`${model.id} → ${result}`, ...details);
  }
  ctx.ui.notify([`lmfpd · ${provider} · 候选来自参考库，仅供参考`, ...results].join("\n"), "info");
}

export default function lmfpd(pi: ExtensionAPI) {
  let busy = false;
  async function handler(args: string, ctx: ExtensionContext) {
    if (busy) return ctx.ui.notify("lmfpd 已在运行", "warning");
    busy = true;
    try { await run(ctx, args); }
    catch (error) { ctx.ui.notify((error as Error).message, "error"); }
    finally { busy = false; }
  }
  pi.registerCommand("lmfpd", { description: "模型指纹检测 · 选择渠道和模型，支持多选", handler });
  pi.registerFlag("lmfpd", { type: "boolean", description: "启动后打开模型指纹检测" });
  pi.on("session_start", (_event, ctx) => {
    if (pi.getFlag("lmfpd") && ctx.mode === "tui") void handler("", ctx);
  });
}
