/**
 * dsh-bilibili-video-summary —— DSH 插件入口。
 *
 * 做三件事：
 *  1. 注册工具 `video_material`：把视频链接变成可总结的素材（元数据 / 转写 / 关键帧 + 拼图）。
 *  2. 注册 skill `bilibili-video-summary`：总结方法论（结论先行、时间轴、画面对照、存疑标注）。
 *  3. 监听 `agent/pre-step`：当用户只发了一条 B 站链接、没提任何要求时，自动把该 skill
 *     作为 user 角色指令注入这一步，实现「贴链接即总结」。用户明确说了要干什么时不动手。
 *
 * 契约依据（DSH 0.2.0-rc.2）：
 *  - defineTool 来自 @deepseek-ai/dsh-tools；ctx.tools.register(tool)
 *  - createUserMessage 来自 @deepseek-ai/dsh-llm
 *  - renderSkillContent 来自 @deepseek-ai/dsh-skill
 *  - ctx.skills.register({ name, description, source, content, invocation, resourceBase })
 */

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { renderSkillContent } from "@deepseek-ai/dsh-skill";
import { doctor, material, probe, VERSION } from "./video-material.mjs";

export const name = "dsh-bilibili-video-summary";

/**
 * 声明本插件依赖的服务。
 *
 * cordis 在 `apply` 里访问未注入的服务属性会直接抛错
 * （`cannot get property "tools" without inject`），
 * 而这个错误发生在宿主启动阶段，会让整个插件加载失败。
 * `ctx.tools` / `ctx.skills` 都是服务，必须在这里先声明。
 */
export const inject = ["tools", "skills"];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_NAME = "bilibili-video-summary";

/** B 站视频/直播回放/短链的识别式。只认链接形态，不做站点白名单判断。 */
const BILIBILI_PATTERN = /https?:\/\/(?:www\.|m\.|live\.)?bilibili\.com\/[^\s<>"']+|https?:\/\/b23\.tv\/[A-Za-z0-9]+/i;

/** 用户明确交代了任务时就不自动注入（这些词说明他要的是别的动作）。 */
const EXPLICIT_INTENT = /总结|摘(?:要|录)|概括|讲(?:了)?(?:什么|啥)|内容|字幕|转(?:写|录)|提(?:取|炼)|翻译|评论|评价|对比|怎么看|为什么|为什么/;

/** 一句话里除了链接还有多少实质内容；全是链接/空白就算「只发了链接」。 */
function isBareLink(content) {
	const stripped = content.replace(BILIBILI_PATTERN, "").replace(/[\s，,。.、:：!！?？~～\-—_()（）[\]【】]/g, "");
	return stripped.length <= 6 && !EXPLICIT_INTENT.test(stripped);
}

/** 把消息的 content 归一成纯文本（content 可能是字符串或 part 数组）。 */
function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

/**
 * 找这一步新提到的、且需要自动总结的 B 站链接。
 * 只看这一批 claimed 消息里的用户输入；已经处理过的历史不会重复触发，
 * 因为每次 pre-step 只拿到当前新被认领的消息。
 * @returns {string|undefined} 命中的链接。
 */
function autoTriggerUrl(messages) {
	for (const message of messages ?? []) {
		if (message?.role !== undefined && message.role !== "user") continue;
		const text = textOf(message);
		if (text === "" || !BILIBILI_PATTERN.test(text)) continue;
		if (!isBareLink(text)) continue;
		return BILIBILI_PATTERN.exec(text)?.[0];
	}
	return undefined;
}

export function apply(ctx) {
	// ---------------------------------------------------------------------
	// 1. 工具：准备素材
	// ---------------------------------------------------------------------
	ctx.tools.register(defineTool({
		name: "video_material",
		description: [
			"把一个视频链接变成可总结的素材：元数据、时间轴转写稿、关键帧缩略图与拼图（接触印相纸）。",
			"适用于 B 站以及 yt-dlp 支持的其他站点。",
			"先用 action=probe 确认这是目标视频并拿到标题/时长；再用 action=material 准备完整素材。",
			"拿到素材后：读 sheets/ 下的拼图通读全片画面（每张含 16 格，比逐张读图快十几倍），",
			"对关键片段再回读 frames/ 下的单张全分辨率图核对文字与数据。",
			"注意：转写稿由语音识别产出，人名、型号、专业名词常出错，必须以画面文字为准。"
		].join(" "),
		parameters: {
			action: {
				type: "string",
				required: true,
				enum: ["doctor", "probe", "material"],
				description: "doctor 检查 yt-dlp/ffmpeg 是否就绪（不需要 url）；probe 只取元数据；material 下载并准备全部素材。"
			},
			url: {
				type: "string",
				description: "视频地址，例如 https://www.bilibili.com/video/BVxxxxxxxxx/（doctor 不需要）"
			},
			every: {
				type: "number",
				description: "抽帧间隔秒数，默认 3。画面变化快（演示、游戏）调小，口播访谈调大。"
			},
			audioOnly: {
				type: "boolean",
				description: "只下载音频、不抽帧。仅当只需要文字内容时使用。"
			},
			lang: {
				type: "string",
				description: "转写语言提示，如 zh。留空由识别引擎自动判断。"
			}
		},
		output: {
			// 注意：output.schema 里**任何** required 写法都会让宿主启动失败，两种都不行：
			//   顶层 `required: ["ok"]`  → valueSchemaSpecToJsonSchema 抛
			//     `schema.required is not supported by the value schema DSL`
			//   属性级 `required: true`  → tools.register 的 assertSupportedJsonSchema 抛
			//     `schema.properties.ok.required is not supported on type "boolean"`
			// 所以输出 schema 一律不标必填（参数 schema 不受影响，那里可以正常用 required: true）。
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: { type: "boolean" },
					action: { type: "string" },
					error: { type: "string" },
					hint: { type: "string" },
					title: { type: "string" },
					uploader: { type: "string" },
					duration: { type: "number" },
					outDir: { type: "string" },
					transcriptFile: { type: "string" },
					sheetsDir: { type: "string" },
					sheetsIndex: { type: "string" },
					framesDir: { type: "string" },
					framesIndex: { type: "string" },
					metaFile: { type: "string" },
					transcriptSource: { type: "string" },
					mode: { type: "string" },
					degraded: { type: "string" },
				report: { type: "string" }
				}
			},
			render: (_args, value) => [{ type: "text", text: renderResult(value) }]
		},
		async execute(args) {
			if (args.action === "doctor") {
				try {
					return doctorResult(await doctor());
				} catch (error) {
					return { ok: false, action: "doctor", error: message(error) };
				}
			}
			if (typeof args.url !== "string" || args.url.trim() === "") {
				return {
					ok: false,
					action: args.action,
					error: "缺少 url。probe 与 material 都需要视频地址；只有 action=doctor 不需要。"
				};
			}
			if (args.action === "probe") {
				try {
					const info = await probe({ url: args.url });
					return compact({
						ok: true,
						action: "probe",
						title: info.title,
						uploader: info.uploader,
						duration: info.duration,
						hint: info.subtitleLangs.length > 0
							? `站方有字幕（${info.subtitleLangs.join(", ")}），material 会优先使用它，比语音识别准确。`
							: "站方无字幕，将使用语音识别；人名与型号需对照画面核对。"
					});
				} catch (error) {
					return { ok: false, action: "probe", error: message(error) };
				}
			}
			try {
				const result = await material({
					url: args.url,
					every: args.every,
					audioOnly: args.audioOnly === true,
					lang: args.lang
				});
				return compact({
					ok: true,
					action: "material",
					title: result.title,
					uploader: result.uploader,
					duration: result.duration,
					outDir: result.outDir,
					mode: result.mode,
					transcriptFile: result.transcriptFile ?? undefined,
					transcriptSource: result.transcript?.source,
					sheetsDir: result.sheetsDir ?? undefined,
					sheetsIndex: result.sheetsIndex ?? undefined,
					framesDir: result.framesDir ?? undefined,
					framesIndex: result.framesIndex ?? undefined,
					metaFile: result.metaFile,
					degraded: result.degraded
						? `${result.degraded.reason}。本次只有音轨与转写，没有画面；总结时必须声明「仅音频」，不要把转写当已验证的事实。`
						: undefined,
					hint: result.degraded
						? result.degraded.fix
						: result.missingTools.length > 0
							? `缺少外部工具：${result.missingTools.join("；")}`
							: undefined
				});
			} catch (error) {
				return { ok: false, action: "material", error: message(error) };
			}
		}
	}));

	// ---------------------------------------------------------------------
	// 2. Skill：总结方法论
	// ---------------------------------------------------------------------
	const skillText = SKILL_BODY;
	ctx.skills.register({
		name: SKILL_NAME,
		description: "总结 B 站/视频链接的内容：先用 video_material 取出转写与关键帧，再产出结论先行的中文总结，含时间轴与画面对照校正。",
		// source 必须是字符串：skills.register() 的运行时校验不查它，
		// 但真正加载技能正文时（skill 工具 / validateDefinition）会强制要求，
		// 缺了就会报 `loaded skill "xxx" source must be a string`。
		source: `plugin:${name}`,
		content: skillText,
		resourceBase: { kind: "directory", path: HERE }
	});

	// ---------------------------------------------------------------------
	// 3. 只发链接就自动总结
	// ---------------------------------------------------------------------
	ctx.on("agent/pre-step", async ({ messages, signal }, next) => {
		const decision = await next();
		if (decision.kind === "reject") return decision;
		const url = autoTriggerUrl(messages);
		if (url === undefined) return decision;
		signal?.throwIfAborted?.();
		const injection = createUserMessage({
			content: [{
				type: "text",
				text: [
					renderSkillContent({ name: SKILL_NAME, provider: name, content: skillText }),
					"",
					`<auto_trigger reason="用户在消息里只提供了视频链接，没有附加任何其他要求">`,
					`目标链接：${url}`,
					"按上面的 skill 说明，直接开始总结这个视频，不要先反问用户想要什么。",
					"</auto_trigger>"
				].join("\n")
			}],
			source: { kind: `plugin:${name}`, plugin: name, form: "snapshot", sections: [{ name: SKILL_NAME, text: skillText }] }
		});
		return { ...decision, messages: [...decision.messages, injection] };
	});
}

/**
 * 去掉值为 undefined 的键。
 *
 * DSH 在工具返回后会做一次严格的 JSON 快照（snapshotToolValue）再按
 * output.schema 校验；而本 schema 是 additionalProperties: false 的封闭对象。
 * 若把 undefined 当「有键但无值」带出去，快照就可能被判成非无损 JSON。
 * 显式剔除，比依赖宿主的宽容度更稳。
 */
function compact(value) {
	const out = {};
	for (const [key, item] of Object.entries(value)) {
		if (item !== undefined) out[key] = item;
	}
	return out;
}

/**
 * 把 doctor() 的结构化结果压成「人能直接读」的一段文字。
 *
 * 输出 schema 是扁平的字符串对象（嵌套对象容易在 DSL 里踩坑），
 * 所以这里只往 `report` 塞文本，不塞结构。
 * @param {object} report doctor() 的返回值。
 * @returns {{ok: boolean, action: string, report: string, hint: string}} 工具结果。
 */
function doctorResult(report) {
	const yt = report.ytDlp.cmd.length > 0
		? `${report.ytDlp.cmd.join(" ")}（${report.ytDlp.version ?? "版本未知"}）`
		: "缺失";
	const lines = [
		`yt-dlp：${yt}`,
		`ffmpeg：${report.ffmpeg.cmd || "缺失"}`,
		`ffprobe：${report.ffprobe.cmd || "缺失"}`,
		`ASR：${report.asr ?? "未配置（可选；缺了只能用站方字幕或纯画面）"}`,
		`能力：画面${report.capabilities.frames ? "可用" : "不可用"}｜视频${report.capabilities.video ? "可用" : "不可用"}｜仅音频+转写${report.capabilities.audioOnly ? "可用" : "不可用"}`,
		`版本：${report.version}（node ${report.node}，${report.platform}）`
	];
	const missing = [
		report.ytDlp.cmd.length === 0 ? report.ytDlp.hint : "",
		report.ffmpeg.cmd === "" ? report.ffmpeg.hint : "",
		report.ffprobe.cmd === "" ? report.ffprobe.hint : ""
	].filter(Boolean);
	return compact({
		ok: report.ok,
		action: "doctor",
		report: lines.join("\n"),
		hint: report.ok
			? report.degraded
				? `能跑，但没有 ffmpeg：可以把视频转成文字，拿不到画面。需要画面对照时再装：\n\n${report.ffmpeg.hint}`
				: "依赖齐全，可以直接总结视频。"
			: `依赖不全，先装好再总结：\n\n${missing.join("\n\n")}`
	});
}

function message(error) {
	return error instanceof Error ? error.message : String(error);
}

/** 工具结果渲染成模型看得懂的简短文本。 */
function renderResult(value) {
	if (value.action === "doctor") {
		return [value.report ?? "", value.hint ?? ""].filter(Boolean).join("\n\n");
	}
	if (value.ok === false) {
		return `素材准备失败：${value.error ?? "未知错误"}`;
	}
	if (value.action === "probe") {
		return [
			`标题：${value.title ?? "(未知)"}`,
			`作者：${value.uploader ?? "(未知)"}`,
			`时长：${value.duration !== undefined ? `${Math.round(value.duration)} 秒` : "(未知)"}`,
			value.hint ?? ""
		].filter(Boolean).join("\n");
	}
	const lines = [
		`素材已就绪：${value.title ?? ""}`,
		value.outDir !== undefined ? `目录：${value.outDir}` : "",
		value.transcriptFile !== undefined
			? `转写稿：${value.transcriptFile}（来源：${value.transcriptSource ?? "未知"}）`
			: "转写稿：无（未配置语音识别，且站方无字幕）",
		value.sheetsIndex !== undefined ? `拼图索引：${value.sheetsIndex}` : "",
		value.sheetsDir !== undefined ? `拼图目录：${value.sheetsDir}` : "",
		value.framesIndex !== undefined ? `单帧索引：${value.framesIndex}` : "",
		value.framesDir !== undefined ? `单帧目录：${value.framesDir}` : "",
		value.degraded !== undefined
			? `⚠ 降级模式（${value.mode ?? "audio-only"}）：${value.degraded}\n下一步：只有转写可用，直接依据文字写总结，并在开头注明「本次没有画面，结论仅来自音频转写」。`
			: "下一步：先读 sheets/ 里的拼图通读全片画面，再对关键片段回读 frames/ 里的单张全分辨率图。",
		value.hint ?? ""
	];
	return lines.filter(Boolean).join("\n");
}

const SKILL_BODY = `# 视频总结

把一条视频链接变成一份让人看得懂、且经得起核对的总结。

## 先取素材

调用 \`video_material\`：

0. \`action=doctor\` —— **第一次用、或上一步报过「缺少外部工具」时先跑它**。它不需要 url，
   返回 yt-dlp / ffmpeg / ASR 的实际情况、可用能力与安装命令。重点看「能力」那一行：
   只要「仅音频+转写」可用就能干活，只是没有画面。yt-dlp 缺失时插件会自动下载便携版，
   不必让用户手动装；只有 ffmpeg 缺失才需要用户介入。
1. \`action=probe\` —— 确认标题、作者、时长。若用户给的链接不是他想说的那个视频，先说清楚。
2. \`action=material\` —— 下载并准备：转写稿 \`transcript.txt\`、关键帧 \`frames/\`、拼图 \`sheets/\`。

素材目录里有什么：

| 文件 | 用途 |
| --- | --- |
| \`meta.json\` | 标题、作者、时长、简介、章节 |
| \`transcript.txt\` | \`[起-止] 文本\` 逐段时间轴转写 |
| \`sheets_index.txt\` | 拼图索引：\`r{行}c{列} 时间 (帧文件)\`；表头是 ASCII，避免编码误读 |
| \`sheets/sheet_*.jpg\` | 每张 16 格关键帧拼图（4×4） |
| \`frames/f_*.jpg\` | 单张全分辨率关键帧 |
| \`frames_index.txt\` | 单帧与时间点对应表（表头同样是 ASCII） |

## 两遍法读画面（这条最重要）

**第一遍**：只读 \`sheets/\` 里的拼图。一份 20 分钟视频大约 12～19 张拼图，比逐张读图快十几倍，
足以看清全片结构：是口播、实拍演示、录屏文档还是素材混剪，以及每段在讲什么。

**第二遍**：对关键片段回读 \`frames/\` 里对应的单张图。拼图格内的小字、型号、数字会糊，
凡是写进总结的具体参数（型号、重量、价格、比例、版本号）都必须回读单帧确认。

如果画面是**静止的文档或幻灯片**，on-screen 文字比语音识别可靠得多——以画面为准。
如果画面是**实拍**（人物、演示、对比图版），画面用来确认型号与数据，论据以讲述为准。

## 转写稿的坑

语音识别对人名、型号、专业名词几乎必错（例：「Mate XTS」被识别成「钱带/浅带」，
「长鑫」被识别成「长心/常心」）。规则：

- 凡涉及**型号、人名、公司名、数字**，一律回画面核对；核对不到就别写死。
- 拿不准的专有名词标「存疑」，或用音近写法加括号说明，不要假装确定。
- 明显的同音错字直接改（如「白菜价」被识别成「白色价」），但不要在没证据时改写原意。

## 没有画面时怎么办（降级模式）

机器上没有 ffmpeg 时，\`material\` 不会直接失败，而是退成「仅音频」：结果里会带
\`degraded\` 字段，只有音轨与转写，没有 \`frames/\` 与 \`sheets/\`。这时：

- **不要假装看过画面。** 总结第一句就写清「本次没有画面，结论仅来自音频转写」。
- 具体型号、参数、价格、人名一律不要写死；拿不准就标「转写此处不清」。
- 结尾提一句：装上 ffmpeg 后重跑一次，就能拿到关键帧做画面对照。

## 怎么写这份总结

**先给一句话结论**，再展开。细节堆太多会把主线埋掉——用户最需要的是「这视频到底在说什么」。

推荐结构：

1. **一句话结论** —— 谁、在说什么事、结论是什么。不超过两行。
2. **主线展开** —— 按视频自己的逻辑分段，每段一个小标题。用视频里的原话和例子，别换成自己的抽象词。
3. **关键时间轴** —— \`| 时间 | 内容 |\` 表格，只放真正的转折点，十行以内。
4. **具体结论/数据** —— 涉及产品、价格、参数、判断时，给确切数值并注明出处（画面 or 讲述）。
5. **别误解的一点** —— 视频立场容易被误读的地方，用一句话点明边界。
6. **存疑与限制** —— 没核对上的专有名词、单方面说法、无法核实的前提。宁可写「未能确认」。

写作要求：

- 用中文，用大白话。用户说「看不懂」通常是因为术语堆砌和细节淹没主线，不是因为讲得不够多。
- 不添加视频里没有的信息，不替视频作者补充论证。
- 不写「这个视频介绍了……」这类空话，直接讲内容。
- 争议性内容要标明是视频作者的观点，不是事实；涉及双方对线时，说明这是单方面辩词。

## 收尾

在总结末尾用一行给出素材目录路径，方便用户自己核对或追问细节。
`;

export { VERSION };
