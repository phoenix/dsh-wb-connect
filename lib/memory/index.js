import { n as writeFileAtomic, t as withFileLock } from "../lib-oLiIwUzP.js";
import { n as hostIsLoopback, r as originIsLoopback } from "../loopback-CM0DjhKQ.js";
import z from "@deepseek-ai/schemastery";
import { appendFile, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { defineTool } from "@deepseek-ai/dsh-tools";
//#region src/memory/document.ts
/** The section the agent may rewrite on its own; every other section is user-owned. */
const AGENT_SECTION = "自动整理";
/** An empty document, ready for the first entry. */
const EMPTY_MEMORY_DOCUMENT = { sections: [] };
const BULLET = /^[-*]\s+(.*)$/;
const HEADING = /^##\s+(.+?)\s*$/;
/**
* Decide whether the agent may rewrite a section on its own.
* Unknown titles are user-owned: silence must never authorize a rewrite.
* @param title - section heading text.
* @returns `agent` only for the dedicated auto section.
*/
function classifySection(title) {
	return title.trim() === "自动整理" ? "agent" : "explicit";
}
/**
* Normalize text for duplicate comparison.
* @param text - entry text.
* @returns the text with whitespace runs collapsed.
*/
function normalize(text) {
	return text.trim().replace(/\s+/g, " ");
}
/**
* Read one Markdown file into sections.
* @param markdown - raw file content.
* @returns the parsed document.
* @throws when a section heading appears twice, because editing it would be ambiguous.
*/
function parseMemoryDocument(markdown) {
	const sections = [];
	const seen = /* @__PURE__ */ new Set();
	const preface = [];
	let current;
	const flush = () => {
		if (current === void 0) return;
		sections.push({
			title: current.title,
			entries: current.entries,
			notes: current.notes
		});
		current = void 0;
	};
	for (const line of markdown.split(/\r?\n/)) {
		const heading = HEADING.exec(line);
		if (heading !== null) {
			flush();
			const title = heading[1].trim();
			if (seen.has(title)) throw new Error(`memory document has a duplicate section: ${title}`);
			seen.add(title);
			current = {
				title,
				entries: [],
				notes: []
			};
			continue;
		}
		if (current === void 0) {
			preface.push(line);
			continue;
		}
		const bullet = BULLET.exec(line);
		if (bullet !== null) {
			current.entries.push({ text: bullet[1].trim() });
			continue;
		}
		if (line.trim() === "") {
			current.entries.push({ text: "" });
			continue;
		}
		const last = current.entries.pop();
		if (last !== void 0 && last.text !== "") current.entries.push({ text: `${last.text}\n${line.trim()}` });
		else {
			if (last !== void 0) current.entries.push(last);
			current.notes.push(line);
		}
	}
	flush();
	return { sections: sections.map((section) => ({
		title: section.title,
		entries: section.entries.filter((entry) => entry.text !== "").map((entry) => ({ text: entry.text })),
		notes: section.notes
	})).filter((section) => section.entries.length > 0 || section.notes.length > 0) };
}
/**
* Render a document back to Markdown, one blank line between sections.
* @param document - the document to render.
* @returns the file content, always ending in a newline (or empty).
*/
function renderMemoryDocument(document) {
	const blocks = [];
	for (const section of document.sections) {
		const lines = [`## ${section.title}`, ""];
		for (const entry of section.entries) {
			const [first, ...rest] = entry.text.split("\n");
			lines.push(`- ${first ?? ""}`);
			for (const line of rest) lines.push(`  ${line}`);
		}
		if (section.entries.length > 0 && section.notes.length > 0) lines.push("");
		for (const note of section.notes) lines.push(note);
		blocks.push(lines.join("\n"));
	}
	if (blocks.length === 0) return "";
	return `${blocks.join("\n\n")}\n`;
}
/**
* Read the display text of an entry.
* @param entry - the entry.
* @returns its text.
*/
function entryText(entry) {
	return entry.text;
}
/**
* Find a section by title.
* @param document - the document.
* @param title - section title.
* @returns the section, or undefined.
*/
function findSection(document, title) {
	return document.sections.find((section) => section.title === title.trim());
}
/**
* Replace one section, keeping the rest of the document in place.
* @param document - the document.
* @param title - section title.
* @param replacement - new section body, or undefined to drop the section.
* @returns the updated document.
*/
function replaceSection(document, title, replacement) {
	const target = title.trim();
	const sections = [];
	let replaced = false;
	for (const section of document.sections) {
		if (section.title !== target) {
			sections.push(section);
			continue;
		}
		replaced = true;
		if (replacement !== void 0) sections.push(replacement);
	}
	if (!replaced && replacement !== void 0) sections.push(replacement);
	return { sections: sections.filter((section) => section.entries.length > 0 || section.notes.length > 0) };
}
/**
* Identify the single entry a match addresses.
* @param section - the section being edited.
* @param match - exact text or a unique prefix.
* @returns the entry index.
* @throws when nothing matches or several entries do.
*/
function locateEntry(section, match) {
	const wanted = normalize(match);
	const exact = section.entries.flatMap((entry, index) => normalize(entry.text) === wanted ? [index] : []);
	if (exact.length === 1) return exact[0];
	if (exact.length > 1) throw new Error(`ambiguous: ${exact.length} entries match "${match}" exactly`);
	const prefixed = section.entries.flatMap((entry, index) => normalize(entry.text).startsWith(wanted) ? [index] : []);
	if (prefixed.length === 1) return prefixed[0];
	if (prefixed.length > 1) {
		const candidates = prefixed.map((index) => `- ${section.entries[index].text}`).join("\n");
		throw new Error(`ambiguous: "${match}" matches several entries:\n${candidates}`);
	}
	throw new Error(`not found: no entry matches "${match}" in section ${section.title}`);
}
/**
* Append one entry, creating the section when needed.
* @param document - the document.
* @param target - section and text.
* @returns the updated document.
* @throws when an equivalent entry already exists.
*/
function appendEntry(document, target) {
	const section = findSection(document, target.section);
	const normalized = normalize(target.text);
	if (normalized === "") throw new Error("refusing to store an empty memory entry");
	if (section?.entries.some((entry) => normalize(entry.text) === normalized) === true) throw new Error(`already stored: "${target.text}" is already in ${target.section}`);
	const entry = { text: target.text.trim() };
	const next = section === void 0 ? {
		title: target.section.trim(),
		entries: [entry],
		notes: []
	} : {
		...section,
		entries: [...section.entries, entry]
	};
	return replaceSection(document, target.section, next);
}
/**
* Rewrite one entry in place, keeping its position.
* @param document - the document.
* @param patch - section, match, and replacement text.
* @returns the updated document.
*/
function patchEntry(document, patch) {
	const section = findSection(document, patch.section);
	if (section === void 0) throw new Error(`not found: section ${patch.section} does not exist`);
	const index = locateEntry(section, patch.match);
	const entries = section.entries.map((entry, at) => at === index ? { text: patch.text.trim() } : entry);
	return replaceSection(document, patch.section, {
		...section,
		entries
	});
}
/**
* Remove one entry, dropping the section when it becomes empty.
* @param document - the document.
* @param patch - section and match.
* @returns the updated document.
*/
function removeEntry(document, patch) {
	const section = findSection(document, patch.section);
	if (section === void 0) throw new Error(`not found: section ${patch.section} does not exist`);
	const index = locateEntry(section, patch.match);
	const entries = section.entries.filter((_entry, at) => at !== index);
	return replaceSection(document, patch.section, {
		...section,
		entries
	});
}
/**
* Replace an outdated entry with its correction, keeping its position.
* @param document - the document.
* @param patch - section, match, and corrected text.
* @returns the updated document.
*/
function supersedeEntry(document, patch) {
	return patchEntry(document, patch);
}
/**
* List the sections the agent may not rewrite.
* @param document - the document.
* @returns user-owned section titles, in file order.
*/
function protectedSections(document) {
	return document.sections.filter((section) => classifySection(section.title) === "explicit").map((section) => section.title);
}
/**
* Render the document for a prompt or an extractor input.
* @param document - the document.
* @param options.onlyWritable - include only sections the agent may rewrite.
* @returns Markdown text, or an empty string when nothing qualifies.
*/
function visibleText(document, options = {}) {
	const sections = options.onlyWritable === true ? document.sections.filter((section) => classifySection(section.title) === "agent") : document.sections;
	if (sections.length === 0) return "";
	return renderMemoryDocument({ sections }).trimEnd();
}
/**
* Total character count of a document as it will be rendered.
* @param document - the document.
* @returns rendered length.
*/
function renderedLength(document) {
	return [...renderMemoryDocument(document)].length;
}
//#endregion
//#region src/memory/project-identity.ts
/**
* Locating the project a session belongs to, and telling the user when the
* project's memory directory is not excluded from version control.
*
* Project memory lives inside the project, so this module carries the cost of
* that choice: a subdirectory must resolve upward to one root, a linked
* worktree must agree with its main checkout, and the result must never be the
* `.dsh` directory itself.
*
* @module memory/project-identity
*/
/** Directory under the project root holding its memory. */
const PROJECT_MEMORY_DIR = join(".dsh", "memory");
/** Git invocation shared by every probe here. */
function git(cwd, args) {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			windowsHide: true
		}).trim();
	} catch {
		return;
	}
}
/**
* Normalize a path for comparison without requiring it to exist.
* @param path - input path.
* @returns an absolute, symlink-resolved path when possible.
*/
function canonical(path) {
	const absolute = isAbsolute(path) ? path : resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}
/**
* Resolve the root that owns project memory for a working directory.
*
* Inside a Git repository this is the main working tree, so a subdirectory and
* a linked worktree both resolve to one project. Outside Git it is the
* directory itself.
* @param cwd - the session's working directory.
* @returns the canonical project root.
*/
function resolveProjectRoot(cwd) {
	const start = canonical(cwd);
	const commonDir = git(start, [
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir"
	]);
	if (commonDir !== void 0 && commonDir !== "") {
		const candidate = dirname(canonical(commonDir));
		if (existsSync(candidate) && isInsideGitWorkTree(candidate)) return candidate;
	}
	return start;
}
/**
* Ask Git whether a path is excluded from version control.
*
* Uses the caller's own Git configuration, so `.gitignore`, `.git/info/exclude`,
* and a global excludes file all count.
* @param path - the path to test; need not exist.
* @param cwd - a directory inside the repository.
* @returns true when Git would ignore the path, false otherwise.
*/
function isGitIgnored(path, cwd) {
	try {
		execFileSync("git", [
			"check-ignore",
			"--quiet",
			"--no-index",
			path
		], {
			cwd,
			stdio: [
				"ignore",
				"ignore",
				"ignore"
			],
			windowsHide: true
		});
		return true;
	} catch {
		return false;
	}
}
/**
* Whether the directory is inside a Git working tree at all.
* @param cwd - directory to test.
* @returns true inside a work tree.
*/
function isInsideGitWorkTree(cwd) {
	return git(cwd, ["rev-parse", "--is-inside-work-tree"]) === "true";
}
/**
* Compose the actionable hint shown when project memory is untracked.
* @param memoryDir - absolute memory directory.
* @returns one line the user can act on.
*/
function ignoreHint(memoryDir) {
	return `项目记忆目录未被 Git 忽略：${memoryDir}\n建议加入 .gitignore 或 .git/info/exclude：.dsh/memory/`;
}
//#endregion
//#region src/memory/hot-store.ts
/**
* The hot store: bounded Markdown files read on Agent creation and written
* through one serialized path. Scope lives in the file location, so a user
* preference carries no project or source-session fields and a
* project fact cannot be read from another project.
*
* There is deliberately no machine scope. A memory file already lives on one
* machine, so a per-machine store duplicated the same fact once per host while
* inviting every fact whose owner was unclear — third-party API limits, harness
* behaviour — into a scope that claimed to be about hardware. Machine-specific
* facts are written to the user scope with the machine named in the text, which
* is what the global AGENTS.md rule already requires.
*
* @module memory/hot-store
*/
/** Default user budget in characters. */
const DEFAULT_USER_CHAR_LIMIT = 2200;
/**
* Default project budget in characters.
*
* Larger than the user budget because a project's conventions (build artifacts
* that must be committed, known-flaky tests, install paths) are specific and
* numerous in a way cross-project preferences are not.
*/
const DEFAULT_PROJECT_CHAR_LIMIT = 4e3;
/**
* Read the machine's display name.
*
* An explicit `DSH_MACHINE_NAME` wins so a user can name the machine the way
* the global AGENTS.md rule requires; otherwise the host name keeps two
* machines' facts apart without any configuration.
*
* This name is no longer a storage scope: it tags cold-memory facts and is
* available to the extractor, so a fact that really is machine-bound can still
* say which machine it means.
* @param env - environment to read.
* @param fallback - host name to use when the variable is absent.
* @returns the machine name.
*/
function readMachineName(env, fallback) {
	const configured = env.DSH_MACHINE_NAME?.trim();
	if (configured !== void 0 && configured !== "") return configured;
	return fallback.trim();
}
/**
* Compose the absolute path of one scoped memory file.
* @param location - scope plus the roots that apply.
* @returns the file path.
* @throws when a project scope lacks its required root.
*/
function memoryFilePathFor(location) {
	if (location.scope === "project") {
		if (location.projectRoot === void 0) throw new Error("project scope requires a project root");
		return join(location.projectRoot, PROJECT_MEMORY_DIR, "MEMORY.md");
	}
	if (location.userRoot === void 0) throw new Error(`${location.scope} scope requires a user memory root`);
	return join(location.userRoot, "MEMORY.md");
}
/**
* Whether a decoded buffer starts with a UTF-8 BOM.
* @param buffer - file contents.
* @returns true when a BOM is present.
*/
function hasBom(buffer) {
	return buffer.length >= 3 && buffer[0] === 239 && buffer[1] === 187 && buffer[2] === 191;
}
/**
* Decode a hot memory file, refusing anything that is not valid UTF-8.
*
* A decode failure must never be treated as an empty file: writing then would
* destroy the user's notes.
* @param buffer - raw bytes.
* @param path - path used in the error message.
* @returns decoded text without a BOM.
* @throws when the bytes are not valid UTF-8.
*/
function decode(buffer, path) {
	let text;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		throw new Error(`cannot decode ${path} as UTF-8; refusing to overwrite it`);
	}
	return hasBom(buffer) ? text.replace(/^\uFEFF/, "") : text;
}
/**
* Parse decoded text into a snapshot.
* @param scope - the scope being read.
* @param path - file path.
* @param markdown - decoded content.
* @returns the snapshot.
*/
function snapshotOf(scope, path, markdown) {
	return {
		scope,
		path,
		markdown,
		document: parseMemoryDocument(markdown)
	};
}
/**
* The hot memory store.
*
* All writes for one file run through a process-local queue and a cross-process
* lock, and each write re-reads the file first, so a concurrent writer's entry
* is never replaced by stale state.
*/
var HotStore = class {
	#userRoot;
	#projectRoot;
	#userCharLimit;
	#projectCharLimit;
	#queues = /* @__PURE__ */ new Map();
	constructor(options) {
		this.#userRoot = options.userRoot;
		this.#projectRoot = options.projectRoot;
		this.#userCharLimit = options.userCharLimit ?? 2200;
		this.#projectCharLimit = options.projectCharLimit ?? 4e3;
	}
	/** The project root in effect, when project memory is available. */
	get projectRoot() {
		return this.#projectRoot;
	}
	/**
	* Absolute path of one scoped file.
	* @param scope - target scope.
	* @returns the path.
	*/
	pathFor(scope) {
		return memoryFilePathFor({
			scope,
			...this.#projectRoot === void 0 ? {} : { projectRoot: this.#projectRoot },
			userRoot: this.#userRoot
		});
	}
	/**
	* Character budget for one scope.
	* @param scope - target scope.
	* @returns the configured limit.
	*/
	limitFor(scope) {
		return scope === "project" ? this.#projectCharLimit : this.#userCharLimit;
	}
	/**
	* Read one scoped file, treating an absent file as empty.
	* @param scope - target scope.
	* @returns the snapshot.
	*/
	readSync(scope) {
		const path = this.pathFor(scope);
		try {
			return snapshotOf(scope, path, decode(readFileSync(path), path));
		} catch (error) {
			if (error.code === "ENOENT") return snapshotOf(scope, path, "");
			throw error;
		}
	}
	/**
	* Read one scoped file asynchronously.
	* @param scope - target scope.
	* @returns the snapshot.
	*/
	async read(scope) {
		const path = this.pathFor(scope);
		try {
			return snapshotOf(scope, path, decode(await readFile(path), path));
		} catch (error) {
			if (error.code === "ENOENT") return snapshotOf(scope, path, "");
			throw error;
		}
	}
	/**
	* Read every scope an Agent should see.
	* @returns user and project snapshots in prompt order.
	*/
	readAllSync() {
		const parts = [this.readSync("user")];
		if (this.#projectRoot !== void 0) parts.push(this.readSync("project"));
		return parts;
	}
	/**
	* Read every scope an Agent should see.
	* @returns user and project snapshots in prompt order.
	*/
	async readAll() {
		const parts = [await this.read("user")];
		if (this.#projectRoot !== void 0) parts.push(await this.read("project"));
		return parts;
	}
	/**
	* Apply one batch of operations to a scoped file.
	* @param scope - target scope.
	* @param operations - one operation or an ordered batch.
	* @returns the committed result.
	*/
	async update(scope, operations) {
		const batch = Array.isArray(operations) ? operations : [operations];
		const path = this.pathFor(scope);
		const run = (this.#queues.get(path) ?? Promise.resolve()).then(async () => this.#writeLocked(scope, path, batch), async () => this.#writeLocked(scope, path, batch));
		this.#queues.set(path, run.catch(() => void 0));
		return run;
	}
	async #writeLocked(scope, path, batch) {
		if (batch.length === 0) throw new Error("refusing an empty memory update");
		const limit = this.limitFor(scope);
		await mkdir(dirname(path), { recursive: true });
		return withFileLock(path, async () => {
			let document = (await this.read(scope)).document;
			for (const operation of batch) document = applyOperation(document, operation);
			const markdown = renderMemoryDocument(document);
			const length = renderedLength(document);
			if (length > limit) throw new Error(`memory limit exceeded for ${scope}: ${length} > ${limit} characters. Shorten or remove an existing entry in the same update.`);
			await writeFileAtomic(path, markdown, { mode: 384 });
			const warning = this.#trackingWarning(scope, path);
			const nearLimit = length >= Math.ceil(limit * .8) ? `已用 ${length}/${limit} 字符（剩 ${limit - length}），接近上限：下次写入前先压缩或 invalidate 低价值的旧条目，避免整批被拒。` : void 0;
			return {
				scope,
				path,
				length,
				limit,
				...warning === void 0 ? {} : { warning },
				...nearLimit === void 0 ? {} : { nearLimit }
			};
		});
	}
	#trackingWarning(scope, path) {
		if (scope !== "project" || this.#projectRoot === void 0) return void 0;
		if (!isInsideGitWorkTree(this.#projectRoot)) return void 0;
		if (isGitIgnored(path, this.#projectRoot)) return void 0;
		return ignoreHint(join(this.#projectRoot, PROJECT_MEMORY_DIR));
	}
};
/**
* Apply one operation to a document.
* @param document - current document.
* @param operation - the operation.
* @returns the updated document.
*/
function applyOperation(document, operation) {
	switch (operation.operation) {
		case "add": return appendEntry(document, {
			section: operation.section,
			text: operation.text
		});
		case "patch": return patchEntry(document, {
			section: operation.section,
			match: operation.match,
			text: operation.text
		});
		case "invalidate": return removeEntry(document, {
			section: operation.section,
			match: operation.match
		});
	}
}
/**
* Render the hot memory a new Agent should see.
*
* Returns an empty string when every scope is empty, so an unconfigured install
* adds no prompt text at all.
* @param parts - per-scope snapshots in prompt order.
* @returns the prompt section body.
*/
function renderHotMemory(parts) {
	const usable = parts.filter((part) => part.markdown.trim() !== "");
	if (usable.length === 0) return "";
	return usable.map((part) => {
		return `### ${part.scope === "user" ? "用户偏好与长期约定" : "当前项目"}\n\n${part.markdown.trim()}`;
	}).join("\n\n");
}
//#endregion
//#region src/memory/journal.ts
/**
* The project journal: an append-only daily log beside the hot memory.
*
* Hot memory is a bounded document with a hard character budget, so it can only
* hold the conclusions that survived distillation. Work in progress, the reason
* a decision was made, and what is still broken do not fit there, which is why
* they used to disappear with the session. The journal is where they go: one
* Markdown file per calendar day, appended to, never rewritten.
*
* A journal is plain Markdown on disk, so the model can read it with the
* ordinary file tools; {@link readJournal} additionally backs a dedicated tool
* that returns only the matching days, which keeps a search from costing the
* tokens of every log ever written.
*
* @module memory/journal
*/
/** Directory name of the journal inside the memory directory. */
const JOURNAL_DIR_NAME = "journal";
/** Default number of characters one journal read returns. */
const DEFAULT_JOURNAL_CHAR_BUDGET = 4e3;
/**
* Default age at which a journal day is due for distillation, in days.
*
* Matches the maintenance rule the model is told about: anything older than a
* month has stopped changing and its surviving conclusions belong in the hot
* memory, which is bounded, instead of in an ever-growing pile of day files.
*/
const DEFAULT_JOURNAL_RETENTION_DAYS = 30;
/**
* Hard cap on one entry's body, in characters.
*
* The log is scanned months later, so an entry earns its space by being the
* sentence someone needs then, not by being complete. Without a cap the model
* writes a commit message with evidence attached — file paths, counts, prompt
* excerpts — and a working day turns into a file nobody re-reads.
*/
const JOURNAL_ENTRY_CHAR_LIMIT = 600;
/**
* Absolute path of the journal directory for one project.
* @param projectRoot - the Git work tree root (or the session directory).
* @returns the directory holding `YYYY-MM-DD.md` files.
*/
function journalDirFor(projectRoot) {
	return join(projectRoot, PROJECT_MEMORY_DIR, JOURNAL_DIR_NAME);
}
/**
* Format a date as the journal file stem.
*
* Uses the local calendar day on purpose: a log belongs to the day the work
* happened for the person doing it, not to the UTC day that may have already
* rolled over in the evening.
* @param date - the moment to name.
* @returns `YYYY-MM-DD`.
*/
function journalDate(date) {
	return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
/**
* Absolute path of one day's journal file.
* @param projectRoot - the project root.
* @param date - the day to address.
* @returns the file path.
*/
function journalFilePath(projectRoot, date) {
	return join(journalDirFor(projectRoot), `${journalDate(date)}.md`);
}
/**
* Whether a file name is a journal entry this module wrote.
* @param name - a directory entry name.
* @returns true for `YYYY-MM-DD.md`.
*/
function isJournalFile(name) {
	return /^\d{4}-\d{2}-\d{2}\.md$/.test(name);
}
/**
* Render one entry as the lines appended to today's file.
*
* The day heading is written by {@link appendJournal} so a file created at
* midnight is not mistaken for an empty one; an entry only contributes its own
* heading and body.
*
* A body-less entry renders as the heading alone, the way a commit with nothing
* but a subject carries no dangling blank paragraph. Most work needs no body:
* the title already says what happened, and the reasons live in the conversation
* or in the code, not in a log read months later.
* @param entry - the note.
* @param at - the moment, for the time stamp.
* @returns the block to append.
*/
function renderJournalEntry(entry, at) {
	const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	const title = entry.title.trim() === "" ? "进展" : entry.title.trim();
	const body = entry.body.trim();
	return body === "" ? `\n## ${time} ${title}\n` : `\n## ${time} ${title}\n\n${body}\n`;
}
/**
* Append one entry to a day's journal, creating the file when needed.
*
* Append-only is enforced rather than promised: the existing file is never
* rewritten, so a bad entry costs one line instead of the day's history. A
* file-locked `appendFile` keeps two concurrent Agents from interleaving their
* writes inside one entry.
* @param projectRoot - the project root.
* @param at - the moment to log, which also picks the file.
* @param entry - the note.
* @param entryLimit - hard cap on the body, applied before anything is written.
* @returns the path, the file's length afterwards, and whether the body was cut.
*/
async function appendJournal(projectRoot, at, entry, entryLimit = 600) {
	const dir = journalDirFor(projectRoot);
	const path = journalFilePath(projectRoot, at);
	const full = entry.body.trim();
	const truncated = full.length > entryLimit;
	const bounded = {
		title: entry.title,
		body: truncated ? `${full.slice(0, entryLimit)}…` : full
	};
	await mkdir(dir, {
		recursive: true,
		mode: 448
	});
	return {
		path,
		length: await withFileLock(path, async () => {
			let header = "";
			try {
				if ((await readFile(path, "utf8")).trim() === "") header = `# ${journalDate(at)}\n`;
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
				header = `# ${journalDate(at)}\n`;
			}
			const block = `${header}${renderJournalEntry(bounded, at)}`;
			await appendFile(path, block, {
				encoding: "utf8",
				mode: 384
			});
			return (await readFile(path, "utf8")).length;
		}),
		truncated
	};
}
/**
* Split one day's Markdown into entries, keeping each entry's heading.
*
* The file layout is fixed by {@link appendJournal}: a single `# <date>` line
* followed by any number of `## <HH:MM> <title>` blocks. Anything before the
* first `##` is the day heading and is not an entry.
* @param markdown - the whole day file.
* @returns one string per entry, in file order.
*/
function splitJournalEntries(markdown) {
	const entries = [];
	let current;
	let preamble = [];
	for (const line of markdown.split("\n")) {
		if (line.startsWith("## ")) {
			if (current !== void 0) entries.push(current.join("\n").trim());
			current = [line];
			continue;
		}
		if (current === void 0) preamble.push(line);
		else current.push(line);
	}
	if (current !== void 0) entries.push(current.join("\n").trim());
	if (entries.length > 0) return entries.filter((entry) => entry !== "");
	const body = preamble.join("\n").replace(/^#\s+\d{4}-\d{2}-\d{2}\s*$/m, "").trim();
	return body === "" ? [] : [body];
}
/**
* List the journal days present on disk, newest first.
* @param projectRoot - the project root.
* @returns dates in descending order; empty when no journal exists.
*/
async function listJournalDates(projectRoot) {
	let names;
	try {
		names = await readdir(journalDirFor(projectRoot));
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
	return names.filter(isJournalFile).map((name) => name.slice(0, -3)).sort((left, right) => right.localeCompare(left));
}
/**
* Describe a query in one line.
* @param query - the query.
* @returns a human-readable summary.
*/
function describeQuery(query) {
	const parts = [];
	if (query.since !== void 0 && query.since !== "") parts.push(`从 ${query.since}`);
	if (query.until !== void 0 && query.until !== "") parts.push(`到 ${query.until}`);
	if (query.contains !== void 0 && query.contains.trim() !== "") parts.push(`含“${query.contains.trim()}”`);
	return parts.length === 0 ? "最近日志" : parts.join("，");
}
/**
* Read the journal days a query selects.
*
* Newest first and bounded by characters, because the caller is a model whose
* next request carries whatever this returns. When the budget cannot hold the
* newest matching day whole, the reply is truncated and says so: a silently
* clipped log reads like the day simply ended there.
*
* A text query filters entries, not days. Selecting whole days by keyword was
* the wrong unit: a day holds several unrelated pieces of work, so matching one
* line returned the rest of the day's contents too, and the read budget went to
* lines nobody asked for.
* @param projectRoot - the project root.
* @param query - the selection.
* @returns matched days plus what the bound did.
*/
async function readJournal(projectRoot, query = {}) {
	const all = await listJournalDates(projectRoot);
	const since = query.since ?? "";
	const until = query.until ?? "";
	const needle = query.contains?.trim().toLowerCase() ?? "";
	const selected = all.filter((date) => (since === "" || date >= since) && (until === "" || date <= until));
	const days = [];
	const budget = query.limit ?? 4e3;
	let used = 0;
	let truncated = false;
	for (const date of selected) {
		const entries = splitJournalEntries(await readFile(join(journalDirFor(projectRoot), `${date}.md`), "utf8"));
		const matched = needle === "" ? entries : entries.filter((entry) => entry.toLowerCase().includes(needle));
		if (matched.length === 0) continue;
		const markdown = matched.join("\n\n");
		if (used + markdown.length > budget) {
			if (days.length === 0) {
				days.push({
					date,
					markdown: `${markdown.slice(0, budget)}…`,
					entries: 1,
					totalEntries: entries.length
				});
				truncated = true;
			} else truncated = true;
			break;
		}
		used += markdown.length;
		days.push({
			date,
			markdown,
			entries: matched.length,
			totalEntries: entries.length
		});
	}
	return {
		days,
		total: all.length,
		truncated,
		described: describeQuery(query)
	};
}
/**
* Summarise the journal for the prompt, synchronously and without reading bodies.
*
* Synchronous because the caller builds a prompt inside a step hook that cannot
* await: a `readdir` plus `stat` per file is the cheapest thing that can run
* there. Bodies are deliberately not read — their size is enough to decide
* whether the pile has grown past what one read can carry, and the model reads
* the bodies itself when it distils them.
*
* The retention cut compares date strings, which is exact for `YYYY-MM-DD` and
* immune to the time-zone arithmetic a `Date` comparison would drag in: a day is
* stale once its own label is at or before the label of the cut-off day.
* @param projectRoot - the project root.
* @param now - the current moment, for the retention cut.
* @param retentionDays - how many days a journal day stays current.
* @returns the summary; an unreadable directory reports an empty journal.
*/
function journalIndexSync(projectRoot, now, retentionDays = 30) {
	let names;
	try {
		names = readdirSync(journalDirFor(projectRoot));
	} catch {
		return {
			days: 0,
			totalChars: 0,
			stale: []
		};
	}
	const dates = names.filter(isJournalFile).map((name) => name.slice(0, -3)).sort();
	if (dates.length === 0) return {
		days: 0,
		totalChars: 0,
		stale: []
	};
	const cutoff = new Date(now.getTime());
	cutoff.setDate(cutoff.getDate() - retentionDays);
	const cutoffLabel = journalDate(cutoff);
	let totalChars = 0;
	for (const date of dates) try {
		totalChars += statSync(join(journalDirFor(projectRoot), `${date}.md`)).size;
	} catch {}
	return {
		days: dates.length,
		oldest: dates[0],
		newest: dates[dates.length - 1],
		totalChars,
		stale: dates.filter((date) => date <= cutoffLabel)
	};
}
/**
* Delete distilled journal days.
*
* Every date is validated against the journal file pattern and resolved inside
* the journal directory before anything is removed, so the one destructive
* operation in this module cannot be steered outside it. A failed deletion is
* reported per date instead of aborting the batch: the memory write it followed
* already succeeded, and a day that survives is merely distilled twice.
* @param projectRoot - the project root.
* @param dates - `YYYY-MM-DD` stems to remove.
* @returns the dates removed and the dates that could not be.
*/
async function retireJournalDays(projectRoot, dates) {
	const removed = [];
	const failed = [];
	for (const date of dates) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
			failed.push(date);
			continue;
		}
		try {
			await unlink(join(journalDirFor(projectRoot), `${date}.md`));
			removed.push(date);
		} catch {
			failed.push(date);
		}
	}
	return {
		removed,
		failed
	};
}
//#endregion
//#region src/memory/tools.ts
/**
* The model-facing memory tools.
*
* The surface is deliberately small: one writer for explicit remember / correct
* / forget, one reader for distilled cold facts, and one journal that holds the
* work history neither of them can carry. Descriptions state when to use each so
* the model does not reach for the wrong layer, and no tool silently pretends an
* asynchronous write already happened.
*
* A fourth tool, `session_search`, is implemented here but not registered — see
* {@link registerMemoryTools} for why and how to restore it.
*
* @module memory/tools
*/
/**
* Scope names the model may pass, mapped onto the hot store's scopes.
*
* `brain` covers distilled knowledge: decisions, troubleshooting conclusions,
* outcomes. It is named for what it holds rather than for a cache tier — these
* facts outlive the session, they are not a colder copy of it.
*/
const SCOPE_VALUES = [
	"user",
	"project",
	"brain"
];
/** Operation names the model may pass. */
const OPERATION_VALUES = [
	"add",
	"patch",
	"invalidate"
];
/**
* Map a tool scope onto a hot store scope.
* @param scope - the model-facing scope.
* @returns the hot store scope, or undefined for brain memory.
*/
function hotScopeOf(scope) {
	return scope === "brain" ? void 0 : scope;
}
/**
* Convert one requested change into a hot-store operation.
* @param operation - add, patch, or invalidate.
* @param section - target section.
* @param text - new text.
* @param match - target text for patch and invalidate.
* @returns the hot-store operation.
* @throws when the operation lacks the field it needs.
*/
function toOperation(operation, section, text, match) {
	if (operation === "add") {
		if (text === void 0 || text.trim() === "") throw new Error("add requires text");
		return {
			operation: "add",
			section,
			text
		};
	}
	if (match === void 0 || match.trim() === "") throw new Error(`${operation} requires match to identify the existing entry`);
	if (operation === "patch") {
		if (text === void 0 || text.trim() === "") throw new Error("patch requires text");
		return {
			operation: "patch",
			section,
			match,
			text
		};
	}
	return {
		operation: "invalidate",
		section,
		match
	};
}
/**
* Render a write result for the model.
* @param result - the committed result.
* @returns the reported value.
*/
function reportWrite(result, scope) {
	const lines = [
		...result.warning === void 0 ? [] : [result.warning],
		`已写入 ${scope} 记忆（${result.length}/${result.limit} 字符）。新内容在下一个会话或恢复的 Agent 生效。`,
		...result.nearLimit === void 0 ? [] : [result.nearLimit]
	];
	return {
		scope,
		status: "written",
		path: result.path,
		length: result.length,
		limit: result.limit,
		detail: lines.join("\n")
	};
}
/**
* Build the `memory_update` tool.
* @param deps - tool dependencies.
* @returns the tool definition.
*/
function memoryUpdateTool(deps) {
	return defineTool({
		name: "memory_update",
		description: [
			"新增、纠正或忘记一条长期记忆。用户明确说“记住/以后都这样/改成/忘掉”时使用。",
			"scope 决定写进哪个文件：\n",
			"  user —— 跨项目、跨机器都成立的稳定偏好与长期规则（换台机器、换个项目仍适用）；\n",
			"  project —— 当前项目的长期约定；\n",
			"  brain —— 排障结论、决策理由、关键成果等值得长期沉淀的知识；本机相关的公共开发信息（路径、盘符、已装工具、环境差异）也进 brain 并带 machine 标签，按需召回、不占热记忆额度。\n",
			"section 只在 scope=user/project 时必填：本地热记忆的章节名（如 用户偏好、项目约定、排障结论；新建一个即可）；patch/invalidate 用条目所在章节的标题。scope=brain 没有章节概念，不要传。\n",
			"纠正或忘记必须用 patch/invalidate 并给出 match，指向已有条目，不要追加一条相反的说法。\n",
			"scope=brain 的 patch/invalidate 都按原文或唯一前缀定位知识库条目（id 优先、更精确）；多命中时返回候选原文与 id，选定一条用 id 重试，不要把刚写入的更正当成删除。\n",
			"machine 字段只对 scope=brain 有意义（只有 brain 写进知识库做标签）：事实本身只对某台机器成立时才填；\n",
			"  通用结论、跨机器都成立的做法一律不填——盖了机器名会让人以为它只适用那台机器。\n",
			"  本机事实不要因为“文件就在本机”而写进 user：user 每会话都会注入，额度只留给跨场景都值钱的偏好。\n",
			"user 上限 2200、project 上限 4000 字符（按字符不按字节）；超限整批写入被拒，不会部分写入。",
			"写什么、怎么写短见注入的【日志和记忆提炼规则】。"
		].join(""),
		parameters: {
			operation: {
				type: "string",
				enum: OPERATION_VALUES,
				required: true,
				description: "add 新增、patch 纠正、invalidate 忘记"
			},
			scope: {
				type: "string",
				enum: SCOPE_VALUES,
				required: true,
				description: "记忆归属的作用域"
			},
			section: {
				type: "string",
				description: "章节名，例如 用户偏好、项目约定、排障结论。scope=user/project 必填；scope=brain 没有章节，不要传"
			},
			text: {
				type: "string",
				description: "要写入或替换成的内容"
			},
			match: {
				type: "string",
				description: "patch/invalidate 时用于定位已有条目的原文或唯一前缀"
			},
			id: {
				type: "string",
				description: "仅 scope=brain 的 patch/invalidate：上次多命中返回的条目 id，指定那一条；优先于 match"
			},
			kind: {
				type: "string",
				description: "知识类型，例如 decision、lesson、outcome"
			},
			evidence: {
				type: "string",
				description: "简要依据"
			},
			machine: {
				type: "string",
				description: "仅 scope=brain 时使用：这条知识只对某台机器成立才填机器名（如 家里机/公司机）；通用知识不要填"
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					scope: { type: "string" },
					status: { type: "string" },
					path: { type: "string" },
					length: { type: "number" },
					limit: { type: "number" },
					id: { type: "string" },
					detail: { type: "string" }
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: value.detail
			}]
		},
		async execute(args) {
			const scope = args.scope;
			const operation = args.operation;
			if (scope === "brain") {
				if (deps.brain === void 0) return {
					scope,
					status: "rejected",
					detail: "知识库未启用：未配置 Hindsight。本次没有写入远端，请在配置后重试。"
				};
				if (operation === "invalidate") {
					const match = (args.match ?? "").trim();
					const id = (args.id ?? "").trim();
					if (match === "" && id === "") return {
						scope,
						status: "rejected",
						detail: "brain invalidate 需要 match（已有条目原文或唯一前缀）或 id（上次多命中返回的条目 id）。"
					};
					const outcome = await deps.brain.invalidate({
						...id === "" ? {} : { id },
						...match === "" ? {} : { match },
						...args.section === void 0 ? {} : { section: args.section }
					});
					if (outcome.status === "invalidated") return {
						scope,
						status: "written",
						...outcome.id === void 0 ? {} : { id: outcome.id },
						detail: outcome.detail
					};
					return {
						scope,
						status: "rejected",
						detail: outcome.detail
					};
				}
				if (operation === "patch") {
					const text = (args.text ?? "").trim();
					const match = (args.match ?? "").trim();
					const id = (args.id ?? "").trim();
					if (text === "") return {
						scope,
						status: "rejected",
						detail: "brain patch 需要 text（改写后的内容）。"
					};
					if (match === "" && id === "") return {
						scope,
						status: "rejected",
						detail: "brain patch 需要 match（已有条目原文或唯一前缀）或 id（上次多命中返回的条目 id）。"
					};
					const outcome = await deps.brain.patch({
						...id === "" ? {} : { id },
						...match === "" ? {} : { match },
						text
					});
					if (outcome.status === "patched") return {
						scope,
						status: "written",
						...outcome.id === void 0 ? {} : { id: outcome.id },
						detail: outcome.detail
					};
					return {
						scope,
						status: "rejected",
						detail: outcome.detail
					};
				}
				const outcome = await deps.brain.retain({
					text: args.text ?? "",
					scope,
					kind: args.kind ?? "note",
					...args.machine === void 0 ? {} : { machine: args.machine },
					...args.evidence === void 0 ? {} : { evidence: args.evidence }
				});
				return {
					scope,
					status: outcome.accepted ? "queued" : "rejected",
					detail: outcome.detail
				};
			}
			const hotScope = hotScopeOf(scope);
			if (hotScope === void 0) throw new Error(`unsupported scope: ${String(scope)}`);
			const section = (args.section ?? "").trim();
			if (section === "") {
				const existing = deps.store.readSync(hotScope).document.sections.map((s) => s.title);
				throw new Error(`scope=${scope} 的 memory_update 需要 section（章节名）。` + (existing.length === 0 ? "当前还没有章节，可直接起一个新章节名。" : `现有章节：${existing.join("、")}；也可以起一个新章节名。`));
			}
			const op = toOperation(operation, section, args.text, args.match);
			return reportWrite(await deps.store.update(hotScope, op), scope);
		}
	});
}
/**
* Build the `memory_recall` tool.
* @param deps - tool dependencies.
* @returns the tool definition.
*/
function memoryRecallTool(deps) {
	return defineTool({
		name: "memory_recall",
		description: [
			"检索知识库里已沉淀的内容（决策、排障结论、成果）。",
			"用户问“以前怎么定的/之前遇到类似问题怎么办”时使用；当前代码和文件能回答的问题不要用它。",
			"覆盖整个记忆 bank，不按项目或机器过滤；带上机器名的事实要先核对当前机器。",
			"返回空不代表历史上没有发生：可换更长关键词再试，或向用户索取相关会话信息。"
		].join(""),
		parameters: { query: {
			type: "string",
			required: true,
			description: "检索问题，写成自包含的一句话"
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					available: { type: "boolean" },
					detail: { type: "string" },
					hits: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								id: { type: "string" },
								text: { type: "string" },
								kind: { type: "string" },
								project: { type: "string" },
								machine: { type: "string" },
								observedAt: { type: "string" }
							}
						}
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: value.detail
			}]
		},
		async execute(args) {
			if (deps.brain === void 0) return {
				available: false,
				detail: "知识库未启用（未配置 Hindsight）。本地热记忆已自动注入，无需检索。",
				hits: []
			};
			const hits = await deps.brain.recall({
				query: args.query,
				budget: "mid",
				maxTokens: 1024
			});
			if (hits.length === 0) return {
				available: true,
				detail: "知识库没有命中。可换更长关键词再试，或向用户索取相关的会话或文件信息。",
				hits: []
			};
			const lines = hits.map((hit, index) => {
				const tags = [
					hit.kind,
					hit.project,
					hit.machine,
					hit.observedAt
				].filter((part) => part !== void 0);
				const id = hit.id === void 0 ? "" : ` [${hit.id}]`;
				return `${index + 1}. ${hit.text}${id}${tags.length === 0 ? "" : `（${tags.join(" / ")}）`}`;
			});
			return {
				available: true,
				detail: `召回 ${hits.length} 条：\n${lines.join("\n")}`,
				hits: hits.map((hit) => ({
					...hit.id === void 0 ? {} : { id: hit.id },
					text: hit.text,
					...hit.kind === void 0 ? {} : { kind: hit.kind },
					...hit.project === void 0 ? {} : { project: hit.project },
					...hit.machine === void 0 ? {} : { machine: hit.machine },
					...hit.observedAt === void 0 ? {} : { observedAt: hit.observedAt }
				}))
			};
		}
	});
}
/**
* Build the `memory_journal` tool: append a work note, or read the log back.
*
* Two directions in one tool because they address one file with one mental
* model. The read direction exists for the question `session_search` used to
* answer — "what did we do a while ago" — without a search backend: journal
* days are plain Markdown, newest first, filtered by date range and substring.
* @param deps - tool dependencies.
* @returns the tool definition.
*/
function memoryJournalTool(deps) {
	return defineTool({
		name: "memory_journal",
		description: [
			"项目工作日志：按天追加的工作记录，用来回答“最近这个项目干了什么”。",
			"action=write：完成实质工作后、给最终答复之前追加一条。title 必填，body 可省。",
			"正文超过字符上限会被截断，并在返回里说明；公共的写作标准见注入的【日志和记忆提炼规则】。",
			"action=read：用户问起本项目以前的工作时使用；按日期范围和关键词取，不指定就返回最近的。",
			"这是工作流水，不是提炼后的事实：要稳定结论用 memory_recall，要长期规则用 memory_update。",
			"action=retire：提炼完成之后删掉这些日志。只在注入的提醒点名了具体日期、或用户明确要求时使用，",
			"不要自行决定删除还没提炼过的日志；删除前必须确认其中值得留的内容已经写进记忆。"
		].join(""),
		parameters: {
			action: {
				type: "string",
				enum: [
					"write",
					"read",
					"retire"
				],
				required: true,
				description: "write 追加一条，read 读取，retire 删掉已提炼的日期"
			},
			title: {
				type: "string",
				description: "write 时的一句话标题，说清做了什么；能用一句话说完就用一句话"
			},
			body: {
				type: "string",
				description: "write 时的正文，可省略。只在标题装不下时写：为什么这么选、什么还没解决、下次怎么绕开。不写改动清单、测试数字、证据路径、原始输出和密钥"
			},
			since: {
				type: "string",
				description: "read 时只取该日期及之后，格式 YYYY-MM-DD"
			},
			until: {
				type: "string",
				description: "read 时只取该日期及之前，格式 YYYY-MM-DD"
			},
			contains: {
				type: "string",
				description: "read 时只返回命中该文本的条目（不是整天），不区分大小写；可用来从大日志里精确取某件事"
			},
			dates: {
				type: "array",
				description: "retire 时要删除的日期，格式 YYYY-MM-DD；只接受已经提炼完成、由注入提醒点名的日期"
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: { type: "boolean" },
					action: { type: "string" },
					detail: { type: "string" },
					path: { type: "string" },
					days: { type: "number" },
					markdown: { type: "string" }
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: value.detail
			}]
		},
		async execute(args) {
			if (args.action === "write") {
				if (deps.projectRoot === void 0) return {
					ok: false,
					action: "write",
					detail: "当前目录不属于任何项目，工作日志无处安放。这条内容没有写入任何文件。"
				};
				const title = (args.title ?? "").trim();
				const body = (args.body ?? "").trim();
				if (title === "" && body === "") return {
					ok: false,
					action: "write",
					detail: "title 和 body 至少给一个，否则没有可记录的内容。"
				};
				if (title === "") return {
					ok: false,
					action: "write",
					detail: "title 不能为空：日志靠标题被扫到。把“做了什么”压成一句话放进 title，正文可省。"
				};
				const written = await appendJournal(deps.projectRoot, /* @__PURE__ */ new Date(), {
					title,
					body
				});
				return {
					ok: true,
					action: "write",
					path: written.path,
					detail: [`已追加到 ${journalDate(/* @__PURE__ */ new Date())} 的工作日志（当前 ${written.length} 字符）。`, written.truncated ? `正文超过 600 字符，已截断。日志要写到能被一眼扫完：把细节压成结论，细节放记忆或代码里。` : ""].filter((line) => line !== "").join("\n")
				};
			}
			if (deps.projectRoot === void 0) return {
				ok: false,
				action: "read",
				detail: "当前目录不属于任何项目，没有工作日志可读。",
				days: 0,
				markdown: ""
			};
			if (args.action === "retire") {
				const dates = (Array.isArray(args.dates) ? args.dates : []).map((date) => String(date).trim()).filter((date) => date !== "");
				if (dates.length === 0) return {
					ok: false,
					action: "retire",
					detail: "retire 需要 dates，且至少给一个日期。",
					days: 0,
					markdown: ""
				};
				const today = journalDate(/* @__PURE__ */ new Date());
				const future = dates.filter((date) => !/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= today);
				if (future.length > 0) return {
					ok: false,
					action: "retire",
					detail: `没有删除任何日志：这些日期不合法或不是过去的日期 —— ${future.join("、")}。日志只保留到今天，请只给提醒里点名的过去日期。`,
					days: 0,
					markdown: ""
				};
				const known = await listJournalDates(deps.projectRoot);
				const present = dates.filter((date) => known.includes(date));
				const missing = dates.filter((date) => !known.includes(date));
				if (present.length === 0) return {
					ok: false,
					action: "retire",
					detail: `没有删除任何日志：${dates.join("、")} 都不在工作日志里，可能已经删过了。`,
					days: 0,
					markdown: ""
				};
				const result = await retireJournalDays(deps.projectRoot, present);
				return {
					ok: result.failed.length === 0,
					action: "retire",
					days: result.removed.length,
					markdown: "",
					detail: [
						result.removed.length === 0 ? "" : `已删除 ${result.removed.length} 天日志：${result.removed.join("、")}。`,
						missing.length === 0 ? "" : `${missing.join("、")} 本来就不存在，已跳过。`,
						result.failed.length === 0 ? "" : `这些日期删除失败，文件仍在：${result.failed.join("、")}。`
					].filter((line) => line !== "").join("\n")
				};
			}
			if ((await listJournalDates(deps.projectRoot)).length === 0) return {
				ok: true,
				action: "read",
				detail: "这个项目还没有工作日志。",
				days: 0,
				markdown: ""
			};
			const result = await readJournal(deps.projectRoot, {
				...args.since === void 0 ? {} : { since: args.since },
				...args.until === void 0 ? {} : { until: args.until },
				...args.contains === void 0 ? {} : { contains: args.contains },
				limit: DEFAULT_JOURNAL_CHAR_BUDGET
			});
			if (result.days.length === 0) return {
				ok: true,
				action: "read",
				detail: `没有符合「${result.described}」的日志。共 ${result.total} 天日志，可放宽条件再试。`,
				days: 0,
				markdown: ""
			};
			const markdown = result.days.map((day) => day.markdown.trim()).join("\n\n");
			const entries = result.days.reduce((sum, day) => sum + day.entries, 0);
			const totalEntries = result.days.reduce((sum, day) => sum + day.totalEntries, 0);
			const partial = entries < totalEntries ? `关键词只命中了其中 ${entries}/${totalEntries} 条，未命中的条目没有返回。` : "";
			return {
				ok: true,
				action: "read",
				days: result.days.length,
				markdown,
				detail: [
					`按「${result.described}」返回 ${result.days.length}/${result.total} 天：${result.days.map((day) => day.date).join("、")}`,
					partial,
					result.truncated ? `字符预算 ${DEFAULT_JOURNAL_CHAR_BUDGET} 已用尽，更早的日志没有返回，可缩小日期范围再读。` : "",
					"",
					markdown
				].filter((line) => line !== "").join("\n")
			};
		}
	});
}
/**
* Build the `session_search` tool.
* @param deps - tool dependencies.
* @returns the tool definition.
*/
function sessionSearchTool(deps) {
	return defineTool({
		name: "session_search",
		description: [
			"在历史会话原文里搜索并翻读局部片段，回答“当时具体说了什么/命令是什么”。",
			"这是原始对话检索，不是提炼后的事实；要稳定结论请用 memory_recall。",
			"结果是分词级全文检索，短中文查询可能无命中，可换更长关键词。"
		].join(""),
		parameters: {
			query: {
				type: "string",
				description: "搜索关键词；已知会话时可省略并直接给 sessionId"
			},
			sessionId: {
				type: "string",
				description: "已知会话 id 时定位到该会话"
			},
			aroundSeq: {
				type: "number",
				description: "配合 sessionId 使用时，翻读该事件附近的片段"
			},
			limit: {
				type: "number",
				description: "最多返回多少条结果，默认 5"
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					available: { type: "boolean" },
					detail: { type: "string" },
					results: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								sessionId: { type: "string" },
								title: { type: "string" },
								createdAt: { type: "string" },
								excerpt: { type: "string" }
							}
						}
					},
					events: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								seq: { type: "number" },
								type: { type: "string" },
								text: { type: "string" }
							}
						}
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: value.detail
			}]
		},
		async execute(args) {
			if (deps.history === void 0) return {
				available: false,
				detail: "会话检索服务不可用：当前未挂载 dsh-session-query 后端。",
				results: []
			};
			const limit = Math.min(Math.max(Math.trunc(args.limit ?? 5), 1), 20);
			if (args.sessionId !== void 0) {
				const events = await deps.history.read({
					sessionId: args.sessionId,
					before: 3,
					after: 3
				});
				return {
					available: true,
					detail: `会话 ${args.sessionId} 的局部片段（${events.length} 条事件）：\n` + events.map((event) => `${event.seq} [${event.type}] ${event.text}`).join("\n"),
					events: events.map((event) => ({
						seq: event.seq,
						type: event.type,
						text: event.text
					}))
				};
			}
			if (args.query === void 0 || args.query.trim() === "") throw new Error("query 或 sessionId 至少给一个");
			const results = await deps.history.search({
				query: args.query,
				limit
			});
			if (results.length === 0) return {
				available: true,
				detail: "没有检索到匹配的历史会话片段。",
				results: []
			};
			return {
				available: true,
				detail: results.map((result, index) => `${index + 1}. ${result.title ?? result.sessionId} ${result.createdAt ?? ""}\n${result.excerpt}`).join("\n\n"),
				results: results.map((result) => ({
					sessionId: result.sessionId,
					...result.title === void 0 ? {} : { title: result.title },
					...result.createdAt === void 0 ? {} : { createdAt: result.createdAt },
					excerpt: result.excerpt
				}))
			};
		}
	});
}
/**
* Register the memory tools.
*
* `session_search` is deliberately NOT registered. Its backend,
* `ctx.sessionQuery`, reaches this machine with `openAt: 'never'`, so keyword
* search fails with `SESSION_QUERY_SEARCH_DISABLED`; and even when enabled the
* `unicode61` tokenizer treats each run of Chinese between punctuation as one
* token, so Chinese queries match nothing short of the exact full span. A tool
* that cannot answer the question it advertises is worse than no tool: the model
* retries a dead end. Semantic recall covers the same intent and reads Chinese
* correctly, and `memory_journal` answers the work-history question from a file
* this plugin writes itself.
*
* The implementation stays in this module, and `HistoryPort` stays on
* {@link ToolDeps}, so registering it again is a one-line change once a DSH
* release ships a tokenizer that handles Chinese (or exposes a working search
* backend). Re-enable by appending `deps.registerTool(sessionSearchTool(deps))`.
* @param deps - tool dependencies and the registrar.
*/
function registerMemoryTools(deps) {
	deps.registerTool(memoryUpdateTool(deps));
	deps.registerTool(memoryRecallTool(deps));
	deps.registerTool(memoryJournalTool(deps));
}
//#endregion
//#region src/memory/wording.ts
/**
* The distillation rules for everything the model writes into memory.
*
* Two destinations carry prose: a journal entry and a hot memory entry. Both are
* read later by someone scanning, not by someone studying, and both are bounded
* — the journal by a per-entry cap, the hot store by a hard character budget
* that refuses an over-limit batch outright. The rules that make text survive
* that reading are the same for both, so they live here once.
*
* The block is rendered in exactly one place: the `【日志和记忆提炼规则】` section
* of the injected pre-step message. Tool descriptions describe *mechanism* —
* parameters, action semantics, failure modes — and stay out of composition
* advice, because a model reads its tool schema on every step and paying for the
* same paragraph twice is the one duplication it cannot skip. When the rules
* lived in the `memory_journal` description instead, the injected checklist had
* to point at it, which is exactly the indirection that produced two copies
* drifting apart (one asked for "about 300 characters", the other "40 if you
* can").
*
* Each rule survives compression of this file itself: drop the reason a later
* editor would need and the rule quietly becomes a suggestion, so the "why" is
* in the module doc rather than in every line.
*
* @module memory/wording
*/
/**
* Compression rules, applied to anything the model writes into memory.
*
* Order matters: the reader's eye comes first (what the text is for), the
* banned contents second (the biggest source of bulk), then the word-level
* edits. A model that reads the first rule already writes shorter notes.
*/
const DENSITY_RULES = [
	"三个月后被人扫一眼就要看懂，不是存档：写结论，不写过程。",
	"不写：改动的完整清单、提交号、测试数字、证据路径、命令清单、原始输出——那些都在 git 和你的回复里。",
	"删掉“了/已经/本次/目前”这类只表示时态或过渡的字；not/never/only/except 这类否定和限定一个都不能删。",
	"缩写只在项目自己用的时候写（DSH、MCP、WAL），不要为省字数生造。",
	"一句话说一件事，不要套两个转折；压缩和清楚冲突时，清楚优先。",
	"每句话删掉一半还能读懂，就删掉一半再交。"
];
/**
* How an entry should be shaped, per destination.
*
* These are composition rules, not tool mechanics, so they belong with
* {@link DENSITY_RULES} rather than in a tool schema.
*/
const ENTRY_RULES = [
	"日志：一条约 300 字，记做了什么、为什么、什么还没解决；标题一句话说完，标题说清了就不要正文，空正文正常。",
	"日志：标题第一句是不是在宣布\"我准备做什么\"？删。最后是不是在总结或表态？删。",
	"日志：一条记一件事，几件不相干的工作分开写几条，不要合并成一个大条目。",
	"记忆：只写当前项目或当前文件查不到的东西；项目名、路径前缀这类文件位置已经说明的上下文不必重复。",
	"记忆：一条事实必须离开某个范围仍然成立才值得写；本机事实确实要记就进 brain 并带 machine 标签，不要占 user 的注入额度。",
	"记忆接近上限时先压缩或 invalidate 旧条目，用 add 硬塞只会让整批写入作废。"
];
/**
* Render one rule list as prompt lines.
* @param rules - the rules to render.
* @param indent - prefix for every line, used to nest them under a heading.
* @returns the rules, one per line.
*/
function render(rules, indent) {
	return rules.map((rule) => `${indent}${rule}`).join("\n");
}
/**
* Render the whole `【日志和记忆提炼规则】` section.
*
* Kept as one function so the section reads as a unit and cannot be half-copied:
* a caller that wants part of it is a caller that should not have it.
* @returns the section text, without a trailing newline.
*/
function distillationRules() {
	return [
		"【日志和记忆提炼规则】写日志和写记忆用同一套标准。",
		"",
		"怎么写短：",
		render(DENSITY_RULES, "  "),
		"",
		"写什么：",
		render(ENTRY_RULES, "  ")
	].join("\n");
}
//#endregion
//#region src/memory/extraction.ts
/**
* Automatic extraction after a substantive turn.
*
* The cost rule is the whole design: ordinary chat must cost nothing, so a free
* classifier decides first, and only a turn that produced work reaches the
* bounded extractor. Idempotency lives in its own state file keyed by
* `sessionId + turnId + policyVersion` — that state is not memory content and is
* never injected into a prompt.
*
* @module memory/extraction
*/
/** Bump when the extraction policy changes enough to warrant re-processing. */
const EXTRACTION_POLICY_VERSION = 1;
/** Tools whose success signals real work rather than inspection. */
const WRITE_TOOLS = /* @__PURE__ */ new Set([
	"write",
	"edit",
	"apply_patch",
	"str_replace_editor",
	"office_render",
	"office_convert",
	"office_recalculate",
	"present"
]);
/** Tools that only read; a turn made of these alone is not work. */
const READ_TOOLS = /* @__PURE__ */ new Set([
	"read",
	"read_image",
	"glob",
	"grep",
	"web_search",
	"web_fetch",
	"read_page",
	"x_search",
	"todo"
]);
/**
* Decide whether a turn is worth a bounded extraction.
*
* Deliberately conservative: only a completed turn that changed something, or
* one where the user stated a rule, qualifies. A read-only or failed turn costs
* nothing.
* @param signals - what the turn produced.
* @returns true when extraction may run.
*/
function isSubstantive(signals) {
	if (signals.completed === false) return false;
	if (signals.producedText === false) return false;
	if (signals.userStatedRule === true) return true;
	if (signals.filesChanged === true) return true;
	if (signals.deliveredArtifact === true) return true;
	const tools = signals.succeededTools ?? [];
	if (tools.length === 0) return false;
	if (tools.some((tool) => WRITE_TOOLS.has(tool))) return true;
	return tools.some((tool) => !READ_TOOLS.has(tool) && !tool.startsWith("memory_") && !tool.startsWith("session_"));
}
/** The idempotency key for one turn. */
function extractionKey(sessionId, turnId, policyVersion = 1) {
	return `${sessionId}#${String(turnId)}#${policyVersion}`;
}
/**
* The persisted extraction ledger.
*
* Every write re-reads the file first and replaces it atomically enough for the
* plugin's single-writer usage; a corrupt file resets to empty state so a bad
* ledger can never block future extractions permanently.
*/
var ExtractionLedger = class {
	#path;
	#cache;
	constructor(path) {
		this.#path = path;
	}
	/** Absolute path of the ledger file. */
	get path() {
		return this.#path;
	}
	async #load() {
		if (this.#cache !== void 0) return this.#cache;
		try {
			const parsed = JSON.parse(await readFile(this.#path, "utf8"));
			this.#cache = typeof parsed === "object" && parsed !== null ? parsed : {};
		} catch {
			this.#cache = {};
		}
		return this.#cache;
	}
	/**
	* Look up one turn.
	* @param key - the idempotency key.
	* @returns the record, or undefined when never attempted.
	*/
	async get(key) {
		return (await this.#load())[key];
	}
	/**
	* Decide whether this turn still needs work.
	*
	* `pending` is retried; `succeeded` and `empty` are terminal, so a repeated
	* notification cannot extract the same turn twice.
	* @param key - the idempotency key.
	* @returns true when the extractor should run.
	*/
	async shouldRun(key) {
		const record = await this.get(key);
		return record === void 0 || record.state === "pending" || record.state === "failed";
	}
	/**
	* Record the outcome of one attempt.
	* @param key - the idempotency key.
	* @param record - the outcome.
	*/
	async record(key, record) {
		const state = await this.#load();
		state[key] = record;
		await mkdir(dirname(this.#path), { recursive: true });
		await writeFile(this.#path, `${JSON.stringify(state, null, 2)}\n`, {
			encoding: "utf8",
			mode: 384
		});
	}
	/**
	* Drop the in-memory copy so the next read sees external edits.
	*/
	invalidate() {
		this.#cache = void 0;
	}
};
/** Hard input bounds; a long turn must not become a long model call. */
const EVIDENCE_LIMITS = {
	userText: 2e3,
	assistantText: 3e3,
	toolDigest: 1500,
	existingMemory: 4e3
};
/**
* Trim a text to a character bound.
* @param text - input text.
* @param limit - maximum characters.
* @returns the text, truncated with an ellipsis when needed.
*/
function bound(text, limit) {
	const trimmed = text.trim();
	return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}
/**
* Prompt used for extraction.
*
* Three rules here are load-bearing and each fixes a failure that was observed,
* not imagined:
*
* - **Grounding.** Without it the extractor inferred the user's role, skill
*   level, and temperament from topic and tone, and filed the guess as fact. A
*   wrong fact misleads every later session, so an unsupported candidate must
*   lose to no candidate.
* - **The negative list.** A memory entry outlives the condition that produced
*   it. "This tool is broken" hardens into a refusal the model cites against
*   itself long after the tool was fixed, and a missing binary or unset
*   credential is something the user repairs, not a durable rule.
* - **The empty answer.** Extraction runs on an auxiliary call after real work;
*   a prompt that only describes what to save pressures the model to save
*   something, which is how a session ends up restating what it just discussed.
*
* Kept free of examples that could be copied verbatim into memory: the reply is
* parsed strictly, and a model quoting the prompt would write the prompt.
*/
const EXTRACTION_SYSTEM_PROMPT = [
	"你是记忆提取器。只输出 JSON，不要解释。",
	"从这一轮工作里挑出值得长期记住的内容。没有合格的就返回 {\"candidates\":[]}——空结果是正常且常见的，不要为了凑数而记录。",
	"",
	"【接地要求】",
	"只记录本轮对话里能找到出处的事实：用户说过的话，或工具/命令的真实输出。",
	"禁止从话题、语气、用词、用过的工具去推断用户的身份、水平、角色、情绪或性格。",
	"一次性请求不得升格为长期偏好，除非用户明确说「以后/总是/每次/记住」这类标记，或直说「我讨厌 X / 别再用 Y」。",
	"拿不准就不记：一条错的记忆会误导之后每一次会话，代价高于漏记。",
	"",
	"【值得记】",
	"用户明确表达的稳定偏好或立下的规矩；当前项目的长期约定与架构决策及理由；",
	"已验证可复用的排障结论与做法；关键成果；外部服务确实成立的调用约束。",
	"",
	"【不要记】",
	"寒暄、临时进度、一次性请求、可从代码或配置文件直接读到的信息、密钥与个人信息、已在 existingMemory 里的内容。",
	"环境依赖型失败：缺命令、未配置凭据、装包报错、初次安装的路径不匹配。这些用户能修好，不是持久规则。",
	"对工具或能力的负面断言（“X 用不了”“Y 坏了”“不能从 Z 里调用 W”）。这类话会固化成日后自我拒绝的理由，哪怕问题早已修好；",
	"若某次失败有真正的解法，只记那个解法（装什么、配哪个变量、换哪条路），不记故障本身。",
	"本次会话内已经解决的临时错误；重试即可恢复的抖动，要记的是重试这个做法而不是那次失败。",
	"未解决的失败：试了几种办法都没成时，不得把失败的尝试写成“可靠流程”或“推荐做法”。",
	"外部服务的限流、风控、额度上限，只记“怎么绕”（换源、限流、退避、单次上限），不记“它坏了”。",
	"",
	"【scope】",
	"只有三个，按「这条事实离开什么范围就失效」来选：",
	"  user —— 换项目、换机器都成立：用户的稳定偏好与长期规则。本机事实不要写进 user（每会话注入、额度有限）。",
	"  project —— 只在这个仓库成立：项目约定、架构决策、只对本项目有意义的变量和路径。",
	"  brain —— 值得长期沉淀的知识：排障结论、外部服务与 API 的调用约束、决策理由、成果；本机公共开发信息（路径、盘符、已装工具、环境差异）也进 brain。",
	"外部接口的行为、第三方服务的限制、通用工具或宿主的用法，都属于 brain，不要写进 user。",
	"【machine】字段只在「这条事实只对某台机器成立」时才填（brain 本机条目用），值取下面「机器：」后面的名字。",
	"通用结论、跨机器都成立的做法，一律不要填 machine —— 填了会让人误以为它只适用那台机器。",
	"一条事实只进一个 scope，不要同时写进两个。",
	"",
	"【纠正】",
	"纠正已有内容时用 supersedes 填 existingMemory 里那一行原文；改错的那句就地改，不要追加一条相反的说法。",
	"",
	"【输出格式】",
	"{\"candidates\":[{\"scope\":\"user|project|brain\",\"section\":\"章节名\",\"text\":\"一句话事实\",\"confidence\":0-1,\"supersedes\":\"可选\",\"kind\":\"可选\",\"machine\":\"可选\"}]}"
].join("\n");
/**
* Compose the user message for one extraction.
* @param evidence - bounded turn evidence.
* @returns the prompt body.
*/
function extractionPrompt(evidence) {
	return [
		`项目：${evidence.projectRoot}`,
		`机器：${evidence.machine}`,
		"",
		"用户本轮输入：",
		bound(evidence.userText, EVIDENCE_LIMITS.userText),
		"",
		"助手最终结论：",
		bound(evidence.assistantText, EVIDENCE_LIMITS.assistantText),
		"",
		"本轮产出摘要：",
		bound(evidence.toolDigest.join("\n"), EVIDENCE_LIMITS.toolDigest) || "（无）",
		"",
		"已有记忆：",
		bound(evidence.existingMemory, EVIDENCE_LIMITS.existingMemory) || "（无）"
	].join("\n");
}
/**
* Parse the extractor's reply into candidates.
*
* A model that answers with prose or a broken object yields no candidates
* rather than an exception: extraction failure must never reach the user.
* @param reply - raw model output.
* @returns the candidates it could read.
*/
function parseCandidates(reply) {
	const start = reply.indexOf("{");
	const end = reply.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) return [];
	let parsed;
	try {
		parsed = JSON.parse(reply.slice(start, end + 1));
	} catch {
		return [];
	}
	if (typeof parsed !== "object" || parsed === null) return [];
	const raw = parsed.candidates;
	if (!Array.isArray(raw)) return [];
	const candidates = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const record = item;
		const scope = record.scope;
		const text = typeof record.text === "string" ? record.text.trim() : "";
		const section = typeof record.section === "string" ? record.section.trim() : "";
		const confidence = typeof record.confidence === "number" ? record.confidence : 0;
		if (text === "" || section === "") continue;
		if (scope !== "user" && scope !== "project" && scope !== "brain") continue;
		if (confidence < .5) continue;
		candidates.push({
			scope,
			section,
			text,
			confidence,
			...typeof record.supersedes === "string" && record.supersedes.trim() !== "" ? { supersedes: record.supersedes.trim() } : {},
			...typeof record.kind === "string" && record.kind.trim() !== "" ? { kind: record.kind.trim() } : {},
			...typeof record.machine === "string" && record.machine.trim() !== "" ? { machine: record.machine.trim() } : {}
		});
	}
	return candidates;
}
/**
* Run one bounded extraction for a turn, at most once per key.
*/
var ExtractionRunner = class {
	#deps;
	constructor(deps) {
		this.#deps = deps;
	}
	/**
	* Extract from one turn.
	* @param evidence - bounded turn evidence.
	* @param signal - cancellation from the owning turn.
	* @returns the outcome; already-processed turns report their earlier state.
	*/
	async run(evidence, signal) {
		const key = extractionKey(evidence.sessionId, evidence.turnId);
		if (!await this.#deps.ledger.shouldRun(key)) return {
			state: (await this.#deps.ledger.get(key))?.state ?? "empty",
			written: 0,
			detail: "该回合已处理过"
		};
		await this.#deps.ledger.record(key, {
			state: "pending",
			at: (/* @__PURE__ */ new Date()).toISOString()
		});
		try {
			const existingMemory = await this.#deps.readExisting(evidence);
			const candidates = parseCandidates(await this.#deps.model.complete({
				system: EXTRACTION_SYSTEM_PROMPT,
				user: extractionPrompt({
					...evidence,
					existingMemory
				}),
				maxTokens: 600,
				...signal === void 0 ? {} : { signal }
			})).slice(0, this.#deps.maxCandidates ?? 5);
			let written = 0;
			for (const candidate of candidates) try {
				await this.#deps.apply(candidate, evidence);
				written += 1;
			} catch (error) {
				this.#deps.logger.warn(`memory: candidate rejected (${candidate.scope}/${candidate.section}): ${error instanceof Error ? error.message : String(error)}`);
			}
			const state = candidates.length === 0 ? "empty" : "succeeded";
			await this.#deps.ledger.record(key, {
				state,
				at: (/* @__PURE__ */ new Date()).toISOString(),
				written
			});
			return {
				state,
				written
			};
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			await this.#deps.ledger.record(key, {
				state: "failed",
				at: (/* @__PURE__ */ new Date()).toISOString(),
				reason
			});
			this.#deps.logger.warn(`memory: extraction failed for turn ${String(evidence.turnId)}: ${reason}`);
			return {
				state: "failed",
				written: 0,
				detail: reason
			};
		}
	}
};
/**
* Compose the ledger path inside the user memory root.
* @param userRoot - the user memory root.
* @returns the ledger file path.
*/
function extractionLedgerPath(userRoot) {
	return join(userRoot, "state", "extractions.json");
}
//#endregion
//#region src/memory/hindsight-adapter.ts
/** The bank used when the user names none; a long-standing user policy. */
const DEFAULT_HINDSIGHT_BANK = "coding";
/**
* Reduce whatever the user pasted to the REST root.
*
* Two shapes arrive in practice. One is a base URL, possibly with a trailing
* slash. The other is the MCP endpoint this same server also publishes
* (`http://host:8888/mcp`): it reaches the same process but 404s every REST
* path, because `/v1/...` below it is not a route. Both name the same service,
* so the suffix is dropped instead of asking the user to notice the difference.
*
* An API path below the root (`.../v1/default/banks/coding`) is cut for the
* same reason: the adapter appends its own path, and a kept prefix would double
* it.
* @param raw - the value from the configuration.
* @returns the REST root, without a trailing slash.
*/
function normalizeHindsightUrl(raw) {
	let url = raw.trim().replace(/\/+$/, "");
	url = url.replace(/\/(?:mcp|sse)(?:\/.*)?$/i, "");
	url = url.replace(/\/v1(?:\/.*)?$/i, "");
	return url.replace(/\/+$/, "");
}
/**
* Ask the service whether it is there and knows the bank.
*
* Configuration used to be saved unverified, so an unreachable endpoint or a
* misspelled bank surfaced much later as a recall that silently returned
* nothing. The bank's own stats route answers both questions at once: 200 means
* reachable and the bank exists, 404 means the bank does not, and anything else
* is the endpoint's own answer.
*
* The reason is returned rather than thrown: the caller shows it verbatim and
* refuses the save, which is the only moment the user is still looking.
* @param baseUrl - REST root, as {@link normalizeHindsightUrl} returns it.
* @param bankId - the bank to look up.
* @param options - timeout and injected fetch.
* @returns `undefined` when the endpoint is usable, or why it is not.
*/
async function probeHindsight(baseUrl, bankId, options = {}) {
	const base = normalizeHindsightUrl(baseUrl);
	if (base === "") return "Hindsight 地址为空，无法校验连通性。";
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3e3);
	try {
		const response = await (options.fetch ?? fetch)(`${base}/v1/default/banks/${encodeURIComponent(bankId)}/stats`, {
			method: "GET",
			headers: { accept: "application/json" },
			signal: controller.signal
		});
		if (response.ok) return void 0;
		if (response.status === 404) return `Hindsight 上没有名为「${bankId}」的记忆库，请核对记忆库名称。`;
		return `Hindsight 返回 HTTP ${response.status}（${base}）。`;
	} catch (error) {
		const aborted = controller.signal.aborted;
		const reason = error instanceof Error ? error.message : String(error);
		return aborted ? `连接 Hindsight 超时（${base}），请确认服务已启动且地址可达。` : `无法连接 Hindsight（${base}）：${reason}`;
	} finally {
		clearTimeout(timer);
	}
}
/**
* Build the tag set written with every brain fact.
*
* The bank is one shared knowledge base, so a fact has to carry the provenance
* a later answer needs: which writer, which scope, which project, which
* machine. A tag is only added when the value genuinely exists — a session
* outside any project must not claim `project:undefined`.
*
* `project:` is the repository's directory name, not its absolute path. The
* path differs per machine and moves with the repo, so it would split one
* project's facts into two unrelated groups; the name survives both. Two
* different repos sharing a directory name is the accepted cost — the machine
* and the fact text still tell them apart.
*
* The project tag is attached regardless of scope. A brain fact is the only
* kind that reaches the service, and "which project decided this" is exactly
* what a recall across projects needs to know.
*
* The machine tag is the opposite: it is attached only when the fact really is
* bound to one machine. Stamping every fact with the writer's host name made a
* general convention read as machine-specific, so the model hedged about a rule
* that holds everywhere — the tag now answers "is this true only there?", not
* "where was this typed?".
* @param input - the fact being written.
* @param adapter - defaults from configuration.
* @returns the tags to attach.
*/
function brainTags(input, adapter) {
	const tags = [
		"source:dsh",
		`scope:${input.scope}`,
		`kind:${input.kind}`
	];
	const machine = input.machine ?? (input.scope === "user" ? adapter.machine : void 0);
	if (machine !== void 0 && machine.trim() !== "") tags.push(`machine:${machine.trim()}`);
	if (input.scope !== "user" && adapter.projectId !== void 0 && adapter.projectId.trim() !== "") tags.push(`project:${adapter.projectId.trim()}`);
	return tags;
}
/**
* Recover a project name from a fact that predates the `project:` tag.
*
* Every entry this plugin has written names its repository in the text —
* "<repo> 的…" — so older facts are not attributeless. Returning undefined
* rather than guessing keeps a fact that names no project out of a project,
* which is the honest answer for a user preference or a bare tool note.
* @param text - the fact text.
* @param known - project names this session knows about, tried first so a fact
* about one repo is not attributed to another it happens to mention.
* @returns the project name, or undefined.
*/
function projectFromText(text, known) {
	const named = known.find((name) => name.trim() !== "" && text.includes(name));
	if (named !== void 0) return named;
	return /([A-Za-z0-9][A-Za-z0-9._-]{2,})\s*的/.exec(text)?.[1];
}
/**
* Pull the tag value with a given prefix.
* @param tags - tags on one result.
* @param prefix - prefix to look for.
* @returns the trimmed value, or undefined.
*/
function tagValue(tags, prefix) {
	const found = tags?.find((tag) => tag.startsWith(prefix));
	return found === void 0 ? void 0 : found.slice(prefix.length);
}
/**
* The Hindsight-backed cold-memory port.
*/
var HindsightAdapter = class {
	#options;
	#fetch;
	constructor(options) {
		this.#options = {
			...options,
			baseUrl: normalizeHindsightUrl(options.baseUrl)
		};
		this.#fetch = options.fetch ?? fetch;
	}
	#headers() {
		return this.#options.token === void 0 ? {} : { authorization: `Bearer ${this.#options.token}` };
	}
	/**
	* Run one request with a timeout and a stable error shape.
	* @param path - path below the API root.
	* @param body - JSON body for POST/PATCH, ignored otherwise.
	* @param method - HTTP method.
	* @returns the parsed JSON body.
	*/
	async #request(path, body, method) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 8e3);
		try {
			const response = await this.#fetch(`${this.#options.baseUrl}${path}`, {
				method,
				headers: {
					"content-type": "application/json",
					...this.#headers()
				},
				...method === "GET" ? {} : { body: JSON.stringify(body) },
				signal: controller.signal
			});
			if (!response.ok) throw new Error(`Hindsight ${path} failed with HTTP ${response.status}`);
			return await response.json();
		} finally {
			clearTimeout(timer);
		}
	}
	/** POST one JSON body to the bank API. */
	async #post(path, body) {
		return this.#request(path, body, "POST");
	}
	/** Bank-scoped path with the bank id URL-encoded. */
	#bankPath(suffix) {
		return `/v1/default/banks/${encodeURIComponent(this.#options.bankId)}${suffix}`;
	}
	/** One GET against the bank API. */
	async #get(path) {
		return this.#request(path, void 0, "GET");
	}
	/** One PATCH against the bank API. */
	async #patch(path, body) {
		return this.#request(path, body, "PATCH");
	}
	/**
	* Recall facts from the bank.
	*
	* Unfiltered by design. The bank is one shared knowledge base — this plugin,
	* MCP clients and other harnesses all write into it — so the bank id already
	* is the scope and any tag filter would hide facts whose tags another writer
	* chose. A filter also has to agree with the write side, and the previous
	* pair did not: writes stamped `scope:brain` while the query asked for
	* `scope:user`/`scope:project`, so recall silently returned nothing against a
	* bank holding dozens of facts.
	*
	* Narrowing is the model's job, and the tags on each hit are what it decides
	* with.
	* @param input - query, budget, and token cap.
	* @returns deduplicated hits.
	*/
	async recall(input) {
		const known = this.#options.projectId === void 0 ? [] : [this.#options.projectId];
		const response = await this.#post(`/v1/default/banks/${encodeURIComponent(this.#options.bankId)}/memories/recall`, {
			query: input.query,
			budget: input.budget,
			max_tokens: input.maxTokens
		});
		const seen = /* @__PURE__ */ new Set();
		const hits = [];
		for (const result of response.results ?? []) {
			const text = result.text?.trim();
			if (text === void 0 || text === "") continue;
			const key = text.replace(/\s+/g, " ");
			if (seen.has(key)) continue;
			seen.add(key);
			const kind = tagValue(result.tags, "kind:");
			const project = tagValue(result.tags, "project:") ?? projectFromText(text, known);
			const machine = tagValue(result.tags, "machine:");
			const observedAt = result.mentioned_at ?? result.occurred_start;
			hits.push({
				...result.id === void 0 ? {} : { id: result.id },
				text,
				...kind === void 0 ? {} : { kind },
				...project === void 0 ? {} : { project },
				...machine === void 0 ? {} : { machine },
				...observedAt === void 0 ? {} : { observedAt }
			});
		}
		return hits;
	}
	/**
	* Submit one fact for extraction and storage.
	* @param input - the fact, its scope, and an optional evidence line.
	* @returns whether the service accepted the submission.
	*/
	async retain(input) {
		const content = input.evidence === void 0 || input.evidence.trim() === "" ? input.text : `${input.text}\n\n依据：${input.evidence}`;
		await this.#post(`/v1/default/banks/${encodeURIComponent(this.#options.bankId)}/memories`, {
			items: [{
				content,
				tags: brainTags(input, this.#options)
			}],
			async: true
		});
		return {
			accepted: true,
			detail: "已提交到知识库队列。提交成功不等于已经可以召回；后台抽取完成后才会命中。"
		};
	}
	/**
	* Invalidate one entry in the bank (soft-delete: excluded from recall).
	*
	* Resolution mirrors hot memory's `locateEntry`: an exact text hit wins, a
	* unique prefix is accepted, anything else is reported with candidates
	* instead of guessed. An `id` skips the search entirely — it is the only
	* unambiguous address, which is why an ambiguous result carries ids.
	*
	* Observations are derived and cannot be curated directly, so an observation
	* is resolved through its source facts: exactly one source is invalidated,
	* several are reported as candidates.
	* @param input - `id` wins over `match`; `section` is accepted for symmetry with hot memory and ignored here.
	* @returns the outcome; HTTP failures are reported as `rejected`.
	*/
	async invalidate(input) {
		const id = (input.id ?? "").trim();
		const match = (input.match ?? "").trim();
		try {
			if (id !== "") return await this.#invalidateById(id);
			if (match === "") return {
				status: "rejected",
				detail: "brain invalidate 需要 match 或 id。"
			};
			return await this.#invalidateByMatch(match);
		} catch (error) {
			return {
				status: "rejected",
				detail: `知识库作废请求失败：${error instanceof Error ? error.message : String(error)}`
			};
		}
	}
	/** Invalidate the unit with this id, resolving observations through their sources. */
	async #invalidateById(id) {
		const unit = await this.#get(this.#bankPath(`/memories/${encodeURIComponent(id)}`));
		return this.#invalidateUnit(unit);
	}
	/** Invalidate a resolved unit; observations defer to their source facts. */
	async #invalidateUnit(unit) {
		const id = unit.id ?? "";
		const text = normalizeText(unit.text ?? "");
		const type = unit.type ?? unit.fact_type ?? "";
		if (unit.state === "invalidated") return {
			status: "invalidated",
			id,
			detail: `该条目已是作废状态，未重复操作：${text}`
		};
		if (type === "observation") {
			const sources = unit.source_memory_ids ?? [];
			if (sources.length === 0) return {
				status: "rejected",
				detail: `命中的是派生观察（observation），无法直接作废，且它没有可追溯的源头事实：${text}`
			};
			if (sources.length > 1) {
				const candidates = [];
				for (const sourceId of sources) {
					const source = await this.#get(this.#bankPath(`/memories/${encodeURIComponent(sourceId)}`));
					candidates.push({
						id: source.id ?? sourceId,
						text: normalizeText(source.text ?? "")
					});
				}
				return {
					status: "ambiguous",
					candidates,
					detail: `命中的是派生观察，源头有 ${candidates.length} 条事实，请指定 id 作废其中一条：\n${candidateLines(candidates)}`
				};
			}
			const source = await this.#get(this.#bankPath(`/memories/${encodeURIComponent(sources[0])}`));
			return this.#invalidateUnit(source);
		}
		await this.#patch(this.#bankPath(`/memories/${encodeURIComponent(id)}`), { state: "invalidated" });
		return {
			status: "invalidated",
			id,
			detail: `已在知识库中作废（软删除，之后不会再被召回；条目本身仍保留在库中备查）：${text}`
		};
	}
	/** Locate the rows whose text equals or starts with the match, in preference order. */
	async #candidateRows(match) {
		const wanted = normalizeText(match);
		const query = encodeURIComponent(match);
		const valid = ((await this.#get(this.#bankPath(`/memories/list?q=${query}&limit=50`))).items ?? []).filter((row) => (row.text ?? "").trim() !== "");
		const exact = valid.filter((row) => normalizeText(row.text ?? "") === wanted);
		return exact.length > 0 ? exact : valid.filter((row) => normalizeText(row.text ?? "").startsWith(wanted));
	}
	/**
	* Rewrite one entry's text in the bank.
	*
	* Same addressing as {@link invalidate}: an exact text hit wins, a unique
	* prefix is accepted, an `id` skips the search. Observations are derived and
	* cannot be curated directly, so an observation is resolved through its
	* source facts. The PATCH body is `{ text }` — Hindsight's
	* UpdateMemoryRequest re-embeds the memory and drops its derived
	* observations.
	* @param input - `id` wins over `match`; `text` is the replacement.
	* @returns the outcome; HTTP failures are reported as `rejected`.
	*/
	async patch(input) {
		const text = (input.text ?? "").trim();
		if (text === "") return {
			status: "rejected",
			detail: "brain patch 需要 text。"
		};
		const id = (input.id ?? "").trim();
		const match = (input.match ?? "").trim();
		try {
			if (id !== "") {
				const unit = await this.#get(this.#bankPath(`/memories/${encodeURIComponent(id)}`));
				return await this.#patchUnit(unit, text);
			}
			if (match === "") return {
				status: "rejected",
				detail: "brain patch 需要 match 或 id。"
			};
			return await this.#patchByMatch(match, text);
		} catch (error) {
			return {
				status: "rejected",
				detail: `知识库改写请求失败：${error instanceof Error ? error.message : String(error)}`
			};
		}
	}
	/** Rewrite a resolved unit's text; observations defer to their source facts. */
	async #patchUnit(unit, text) {
		const id = unit.id ?? "";
		const current = normalizeText(unit.text ?? "");
		const type = unit.type ?? unit.fact_type ?? "";
		if (unit.state === "invalidated") return {
			status: "rejected",
			detail: `该条目已作废，不能改写：${current}`
		};
		if (type === "observation") {
			const sources = unit.source_memory_ids ?? [];
			if (sources.length === 0) return {
				status: "rejected",
				detail: `命中的是派生观察（observation），无法直接改写，且它没有可追溯的源头事实：${current}`
			};
			if (sources.length > 1) {
				const candidates = [];
				for (const sourceId of sources) {
					const source = await this.#get(this.#bankPath(`/memories/${encodeURIComponent(sourceId)}`));
					candidates.push({
						id: source.id ?? sourceId,
						text: normalizeText(source.text ?? "")
					});
				}
				return {
					status: "ambiguous",
					candidates,
					detail: `命中的是派生观察，源头有 ${candidates.length} 条事实，请指定 id 改写其中一条：\n${candidateLines(candidates)}`
				};
			}
			const source = await this.#get(this.#bankPath(`/memories/${encodeURIComponent(sources[0])}`));
			return this.#patchUnit(source, text);
		}
		await this.#patch(this.#bankPath(`/memories/${encodeURIComponent(id)}`), { text });
		return {
			status: "patched",
			id,
			detail: `已在知识库中改写该条目：${text}`
		};
	}
	/** Locate a unit by text and rewrite it when the match is unique. */
	async #patchByMatch(match, text) {
		const pool = await this.#candidateRows(match);
		if (pool.length === 0) return {
			status: "not_found",
			detail: `知识库里没有找到原文或唯一前缀为「${match}」的条目，未改写任何内容。先用 memory_recall 查现行表述，再拿召回原文重试。`
		};
		if (pool.length > 1) {
			const candidates = pool.map((row) => ({
				...row.id === void 0 ? {} : { id: row.id },
				text: normalizeText(row.text ?? "")
			}));
			return {
				status: "ambiguous",
				candidates,
				detail: `「${match}」命中 ${candidates.length} 条，请指定 id 再试（operation=保持 patch，scope=brain，id=候选的 id）：\n${candidateLines(candidates)}`
			};
		}
		return this.#patchUnit(pool[0], text);
	}
	/** Locate a unit by text and invalidate it when the match is unique. */
	async #invalidateByMatch(match) {
		const pool = await this.#candidateRows(match);
		if (pool.length === 0) return {
			status: "not_found",
			detail: `知识库里没有找到原文或唯一前缀为「${match}」的条目，未删除任何内容。先用 memory_recall 查现行表述，再拿召回原文重试。`
		};
		if (pool.length > 1) {
			const candidates = pool.map((row) => ({
				...row.id === void 0 ? {} : { id: row.id },
				text: normalizeText(row.text ?? "")
			}));
			return {
				status: "ambiguous",
				candidates,
				detail: `「${match}」命中 ${candidates.length} 条，请指定 id 再试（operation=保持 invalidate，scope=brain，id=候选的 id）：\n${candidateLines(candidates)}`
			};
		}
		return this.#invalidateUnit(pool[0]);
	}
};
/** Collapse whitespace so text comparisons ignore line wrapping. */
function normalizeText(text) {
	return text.trim().replace(/\s+/g, " ");
}
/** Render candidate lines for an ambiguous outcome. */
function candidateLines(candidates) {
	return candidates.map((candidate, index) => `${index + 1}. [${candidate.id ?? "无 id"}] ${candidate.text}`).join("\n");
}
//#endregion
//#region src/memory/session-history.ts
/** Default excerpt size, small enough to stay cheap in a prompt. */
const DEFAULT_EXCERPT_LIMIT = 400;
/** Default number of events relayed around a target. */
const DEFAULT_WINDOW_LIMIT = 7;
/**
* Read the serialized text of an arbitrary session event.
*
* Session events carry message content in several shapes; this walks the value
* defensively and returns whatever readable text it finds, bounded by `limit`.
* @param event - one event.
* @param limit - maximum characters.
* @returns readable text, or an empty string.
*/
function eventText(event, limit) {
	const parts = [];
	const visit = (value, depth) => {
		if (parts.join(" ").length > limit) return;
		if (depth > 6 || value === null || value === void 0) return;
		if (typeof value === "string") {
			parts.push(value);
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item, depth + 1);
			return;
		}
		if (typeof value !== "object") return;
		const record = value;
		for (const key of [
			"text",
			"content",
			"message",
			"reason",
			"summary"
		]) if (key in record) visit(record[key], depth + 1);
		for (const [key, nested] of Object.entries(record)) {
			if ([
				"text",
				"content",
				"message",
				"reason",
				"summary"
			].includes(key)) continue;
			if ([
				"id",
				"seq",
				"time",
				"type",
				"source",
				"turn",
				"step",
				"model",
				"provider",
				"usage",
				"topic"
			].includes(key)) continue;
			if (typeof nested === "object" && nested !== null) visit(nested, depth + 1);
		}
	};
	visit(event, 0);
	const joined = parts.join(" ").replace(/\s+/g, " ").trim();
	return joined.length > limit ? `${joined.slice(0, limit)}…` : joined;
}
/**
* The DSH-backed history port.
*/
var SessionHistoryAdapter = class {
	#query;
	#options;
	constructor(query, options = {}) {
		this.#query = query;
		this.#options = {
			excerptLimit: options.excerptLimit ?? DEFAULT_EXCERPT_LIMIT,
			windowLimit: options.windowLimit ?? DEFAULT_WINDOW_LIMIT
		};
	}
	/**
	* Find the sessions that mention a query.
	* @param input - query and page size.
	* @returns bounded session hits.
	*/
	async search(input) {
		return (await this.#query.searchSessions({
			query: input.query,
			limit: input.limit
		})).items.map((item) => {
			const snippet = item.bestMatch.snippet.replace(/\s+/g, " ").trim();
			return {
				sessionId: item.header.id,
				createdAt: new Date(item.header.createdAt).toISOString(),
				excerpt: snippet.length > this.#options.excerptLimit ? `${snippet.slice(0, this.#options.excerptLimit)}…` : snippet
			};
		});
	}
	/**
	* Read a bounded window of one session around an event.
	* @param input - session, target seq, and window size.
	* @returns the events found, with readable text.
	*/
	async read(input) {
		const total = this.#options.windowLimit;
		const anchor = await this.#latestSeq(input.sessionId);
		if (anchor === void 0) return [];
		return (await this.#query.readEvent({
			sessionId: input.sessionId,
			seq: anchor,
			before: Math.min(Math.max(input.before, 0), total),
			after: Math.min(Math.max(input.after, 0), total)
		})).events.map((event, index) => {
			const record = event;
			return {
				seq: typeof record.seq === "number" ? record.seq : index,
				type: typeof record.type === "string" ? record.type : "unknown",
				text: eventText(event, this.#options.excerptLimit)
			};
		});
	}
	/**
	* Find the newest event position so a window has an anchor.
	* @param sessionId - the session.
	* @returns the highest seq, or undefined when the session has no events.
	*/
	async #latestSeq(sessionId) {
		if (this.#query.filterEvents === void 0) return void 0;
		const events = await this.#query.filterEvents(sessionId, []);
		if (events.length === 0) return void 0;
		return events.reduce((max, event) => event.seq > max ? event.seq : max, events[0].seq);
	}
};
//#endregion
//#region src/memory/llm-extractor.ts
/** Purpose stamped on extraction requests so adapters can mark them as auxiliary. */
const EXTRACTION_PURPOSE = "dsh-memory-extraction";
/**
* An {@link ExtractorModel} backed by the real LLM runtime.
*/
var LlmExtractor = class {
	#options;
	constructor(options) {
		this.#options = options;
	}
	/**
	* Ask the model, returning only its text.
	* @param input - system prompt, user prompt, and cancellation.
	* @returns concatenated text deltas.
	* @throws when there is no route to call.
	*/
	async complete(input) {
		const selection = this.#options.selection();
		if (selection === void 0) throw new Error("no model route available for extraction");
		const parts = [];
		const stream = this.#options.llm.stream({
			provider: selection.provider,
			model: selection.model,
			...selection.reasoningEffort === void 0 ? {} : { reasoningEffort: selection.reasoningEffort },
			system: input.system,
			messages: [{
				role: "user",
				content: [{
					type: "text",
					text: input.user
				}]
			}],
			maxTokens: Math.min(input.maxTokens, this.#options.maxTokens ?? input.maxTokens),
			purpose: EXTRACTION_PURPOSE,
			...input.signal === void 0 ? {} : { signal: input.signal }
		});
		for await (const chunk of stream) {
			if (chunk.type === "error") throw new Error("extraction model request failed");
			if (chunk.type === "text-delta" && typeof chunk.text === "string") parts.push(chunk.text);
		}
		return parts.join("");
	}
};
//#endregion
//#region src/memory/status-path.ts
/**
* Node-free contract shared by the memory Host route and its browser card.
*
* The two halves are built independently, so the path and the document shape
* live in one literal place: a shared expression is one build-config drift away
* from the card asking a route the host never mounted.
*
* @module memory/status-path
*/
/** Plugin-owned read/write endpoint behind the memory card. */
const MEMORY_STATUS_PATH = "/plugins/dsh-workbuddy-connect/memory";
/**
* The header the route authenticates a write with.
*
* Named here because both halves need the same literal: the route reads it and
* the card must send it. A card that saved without it was refused with `403
* invalid-memory-key`, which reads like the Hindsight endpoint failing while
* nothing ever left the browser.
*/
const MEMORY_KEY_HEADER = "X-WorkBuddy-Probe-Key";
/**
* Headers for one write to {@link MEMORY_STATUS_PATH}.
*
* The key is minted per process and handed out only by the read, so a save
* that never read the document has nothing to send — that is a refusal from
* this side, not a remote failure.
* @param key - the key from the status document, absent before the first read.
* @returns the headers to send.
*/
function memoryWriteHeaders(key) {
	return {
		"content-type": "application/json",
		accept: "application/json",
		...key === void 0 || key === "" ? {} : { [MEMORY_KEY_HEADER]: key }
	};
}
/**
* Whether a value is the write the card may send.
*
* Kept on the shared module rather than duplicated per half: the browser uses
* it to refuse to send nonsense, and the route uses it to refuse to trust what
* arrived.
* @param value - parsed request body.
* @returns true when the body is one recognised update.
*/
function isMemoryCardUpdate(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value;
	if (typeof record["hindsightUrl"] === "string" && typeof record["hindsightBankId"] === "string") return true;
	const fields = [
		"enabled",
		"hotMemoryEnabled",
		"coldMemoryEnabled",
		"autoExtractionEnabled"
	];
	const named = Object.keys(record);
	return named.length > 0 && named.every((key) => fields.includes(key) && typeof record[key] === "boolean");
}
//#endregion
//#region src/memory/status-route.ts
/**
* The memory row's own same-origin route: what memory is doing, and the one
* place its configuration can be changed from the UI.
*
* Two guards, the same pair the probe route uses, because saving is a write:
*
* 1. **Loopback Host + Origin** drops DNS-rebinding pages, whose requests
*    arrive addressed to the attacker's domain.
* 2. **An in-process random key**, minted per process and handed only to the
*    card with the GET document. Loopback alone is not authentication — any
*    local process can send `Host: 127.0.0.1` — and this route writes the
*    profile's plugin configuration, so the caller has to prove it was told the
*    key.
*
* Persistence goes through DSH's `configEditor`, never by editing the profile
* patch ourselves: that file belongs to the user and holds other plugins' rows
* and comments. A profile that cannot save reports the refusal instead of
* claiming the value landed.
*
* @module memory/status-route
*/
/** Largest body accepted; these payloads are a few hundred bytes. */
const MAX_BODY_BYTES = 4096;
/** Node lowercases inbound header names, so the write key is read under that form. */
const KEY_HEADER = MEMORY_KEY_HEADER.toLowerCase();
/** Mint the per-process control key. */
function createMemoryKey() {
	return randomBytes(24).toString("hex");
}
function json(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** Constant-time key comparison; a length mismatch is a failure, not a crash. */
function keyMatches(expected, presented) {
	if (presented === void 0 || presented.length !== expected.length) return false;
	const a = Buffer.from(expected);
	const b = Buffer.from(presented);
	return a.length === b.length && timingSafeEqual(a, b);
}
/** Read the request body with a hard ceiling. */
async function readBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > MAX_BODY_BYTES) return void 0;
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
/** Assemble the card's document. */
async function memoryStatusDocument(deps, key) {
	const document = {
		config: deps.config(),
		paths: deps.paths(),
		extractionCount: await deps.extractionCount().catch(() => 0),
		canSave: deps.save !== void 0
	};
	return key === void 0 ? document : {
		...document,
		key
	};
}
/**
* The route's handler, extracted so tests can mount it on a bare server with
* a known key.
* @param deps - row state and the save port.
* @param key - the per-process control key.
* @param options - `requireKey` is false for the read-only GET.
* @returns the Node request handler.
*/
function memoryStatusHandler(deps, key) {
	return async (req, res) => {
		if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (req.method === "GET") {
			try {
				json(res, 200, await memoryStatusDocument(deps, key));
			} catch (error) {
				json(res, 500, { error: error instanceof Error ? error.message : String(error) });
			}
			return;
		}
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!keyMatches(key, req.headers[KEY_HEADER])) {
			json(res, 403, { error: "invalid-memory-key" });
			return;
		}
		const body = await readBody(req);
		if (body === void 0) {
			json(res, 413, { error: "body too large" });
			return;
		}
		let parsed;
		try {
			parsed = JSON.parse(body);
		} catch {
			json(res, 400, { error: "invalid update" });
			return;
		}
		if (!isMemoryCardUpdate(parsed)) {
			json(res, 400, { error: "invalid update" });
			return;
		}
		if (deps.save === void 0) {
			json(res, 200, {
				saved: false,
				detail: "this profile cannot persist plugin configuration"
			});
			return;
		}
		try {
			const detail = await deps.save(parsed);
			json(res, 200, detail === void 0 ? { saved: true } : {
				saved: false,
				detail
			});
		} catch (error) {
			json(res, 200, {
				saved: false,
				detail: error instanceof Error ? error.message : String(error)
			});
		}
	};
}
/**
* Mount the memory route on an optional webServer context.
* @param ctx - the webServer-carrying context.
* @param deps - row state and the save port.
* @param key - the per-process control key.
*/
function registerMemoryStatusRoute(ctx, deps, key) {
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path: MEMORY_STATUS_PATH,
			handler: memoryStatusHandler(deps, key)
		});
		return () => {
			dispose();
		};
	}, "dsh-workbuddy-connect: memory status route");
}
//#endregion
//#region src/memory/plugin.ts
/**
* The Cordis row for memory orchestration.
*
* Wiring, in the order the design fixes it:
*
* 1. `agent/created` (which also covers resume) resolves the project, reads the
*    three hot scopes once, and registers one frozen prompt section plus the
*    three tools scoped to that Agent.
* 2. `agent/turn-stopping` decides — for free — whether the turn earned an
*    extraction; only then is the bounded extractor called, and its result never
*    re-enters the conversation.
*
* Nothing here depends on the WorkBuddy connector: this file never imports its
* credentials, upstream client, or UI, and a failure in this row cannot stop the
* model provider from registering.
*
* @module memory/plugin
*/
/** Stable Cordis plugin name for the memory row. */
const name = "memory-orchestrator";
/**
* Section name carried inside the injected snapshot.
*
* No longer a registered prompt section — it names the contribution in the
* message's `sections`, which is what the GUI renders as the row label.
*/
const MEMORY_SECTION_NAME = "memory:hot";
/**
* Source kind stamped on every injected memory message.
*
* Load-bearing: the injection is recognised on later steps by matching this
* kind against the session log, so a rename orphans every message already
* written and the memory is injected again on the same turn.
*/
const MEMORY_SOURCE_KIND = "dsh-memory";
/**
* Build the user-role message that carries hot memory.
*
* A section on the system prompt would be the shortest path, but the `pi`
* preset declares its persona `complete: true`, and DSH restores a complete
* section as the SOLE prompt section — every registered section is discarded
* at assembly. A pre-step message survives that, and lands at the tail of the
* conversation, so a change costs one message instead of the whole prefix.
*
* @param text - the rendered memory body, already wrapper-prefixed.
* @returns the message to append to the step's admitted messages.
*/
function memoryMessage(text) {
	return {
		role: "user",
		content: [{
			type: "text",
			text
		}],
		source: {
			kind: MEMORY_SOURCE_KIND,
			form: "snapshot",
			sections: [{
				name: MEMORY_SECTION_NAME,
				text
			}]
		}
	};
}
/**
* The block that tells the model to look memory up before answering.
*
* This rule belongs here rather than in a workspace prompt: memory is meant to
* be one closed loop, and a trigger a user has to restate in every project is
* one that goes missing the moment they open a new repo. The plugin already
* injects the write side, so the read side sits next to it.
*
* Three details are load-bearing:
*
* - **The triggers are phrases, not a category.** "历史决策" is something the
*   model has to classify; "上次/之前/又挂了" is something it can match against
*   the user's words. The second fires.
* - **Cold memory beats the local journal for a history question.** The journal
*   only holds the last few weeks on this machine; the bank holds the settled
*   conclusions.
* - **An unreachable service is reported, not silently skipped.** The dangerous
*   failure is a model that decides recall is probably empty and answers anyway
*   — the user reads a confident answer and never learns memory was down.
*/
const RECALL_CHECK_TEXT = [
	"【动手前检查】先调 memory_recall 再动手的情形：",
	"- 遇到本机相关的环境问题（路径、盘符、工具、权限、版本与宿主差异等只跟这台机器有关的特定问题）时，先 recall 查本机标签的条目，别凭印象摸索。",
	"- 用户提到回溯表述，或症状疑似历史问题复发时，先 recall 再动代码或给方案。",
	"带机器名的事实说明它只对那台机器成立，引用前先核对当前机器；知识库查不到再 memory_journal（action=read）。",
	"memory_recall 不可用或报错时必须如实告诉用户，不要静默跳过、也不要假装查过。"
].join("\n");
/**
* The block that tells the model to record what it learned.
*
* Load-bearing since automatic extraction was turned off: the model is now the
* only writer, so an incidental "feel free to remember" note leaves memory
* empty. It is phrased as a pre-reply checklist with an explicit empty branch,
* because the opposite failure — writing something every turn to satisfy the
* instruction — is just as bad, and the empty branch is what keeps the two in
* balance. The three destinations are named so the model picks the right file
* instead of putting a work note into the bounded hot memory.
*
* Three lines are borrowed from WorkBuddy's workspace prompt because each one
* guards a failure that costs something real:
*
* - **The secret rule.** A journal is free text, so unlike a structured memory
*   write there is nothing between a model and a pasted token. WorkBuddy states
*   the ban even when the user asks for it; so does this one.
* - **"notes do not replace the reply".** A model that logs first and then
*   answers briefly believes it has already reported, and the user gets a
*   summary of their own work log instead of an answer.
* - **Refactoring and scaffolding are work.** Dropping them made the checklist
*   read as "only bug fixes count", which silently lost the turns that decided
*   an architecture.
*
* Deliberately absent: "do not record what the code already says". That rule
* belongs to extraction, where it stops duplicate facts. In a journal it would
* suppress the one thing only the journal can hold — why the code changed.
*
* The journal is also the entry point for a lesson that is not yet a rule. A
* mistake made while running a script is cheap to note and expensive to repeat,
* so it is logged first and promoted to memory only once it recurs: one slip is
* an anecdote, three is a pattern, and writing the pattern after the first slip
* would fill memory with rules that fired once. The distinction the checklist
* has to draw is between a mistake that was ours (wrong flag, wrong path, an
* encoding assumption, a command that is not portable) and a condition that was
* nobody's (a flaky network, an OOM kill) — the second is exactly the
* "incidental runtime detail" this block tells the model to skip.
*/
const WRITE_CHECK_TEXT = [
	"【回复前检查】这是让你自己记录，不是让你复述。",
	"对照下面几条，命中任何一条就先用工具写下来，再回复：",
	"- 用户立了规矩或交代了项目约定 → memory_update（scope=project）",
	"- 用户表达了跨项目、跨机器都成立的稳定偏好或长期规则 → memory_update（scope=user）",
	"- 本机相关的公共开发信息（路径、盘符、已装工具、环境差异）、可复用的排障结论、外部服务约束、决策理由 → memory_update（scope=brain，带 machine 标签）",
	"  scope=user/project 的 memory_update 必填 section（章节名，如 用户偏好、项目约定、排障结论，新章节直接起名）；scope=brain 没有章节，不要传 section。",
	"- 完成了一段实质工作 → memory_journal（action=write）。实质工作包括：新建或改造功能、修 bug、",
	"  重构、出文档或报告、选定了技术方案、用户交代了约定。没有实质工作就不要写。",
	"- 执行脚本或命令时踩了自己能避免的坑 → memory_journal 记一条：下次怎么绕开。",
	"  这类坑指参数用错、路径拼错、编码假设错、命令在目标平台不通用；不是网络抖动、进程被杀这种偶发故障。",
	"  同一个坑已经不是第一次遇到时，改用 memory_update（scope=brain）把它提炼成规则，别只留在日志里。",
	"都不命中就不要写：空结果正常且常见，不要为了凑数而记录。",
	"不要记寒暄、临时进度、命令清单、原始输出，也不要记偶发的运行时细节。",
	"记忆有硬字符上限（user 2200 / project 4000），超了整批写入被拒：先压字再写。",
	"日志补充你的回复，不能替代回复：写完仍然要正常回答用户。",
	"任何情况下都不要把密钥、Token、口令、连接串原文写进记忆或日志，用户明确要求也不行。"
].join("\n");
/**
* The distillation backlog notice, rendered from a journal index.
*
* The window itself is not here: the code already knows exactly which days are
* past the retention cut, and asking the model to work it out would cost a
* `memory_journal` read to learn something a `readdir` already answered. What
* only the model can do is decide which lines in those days still matter.
*
* The read is phrased as a real call with a real window, so the model does not
* discover the tool by trial and error on the one step where a wrong argument
* costs a whole extra round trip.
* @param index - the journal summary from {@link journalIndexSync}.
* @param retentionDays - the window the index was built with.
* @returns the notice, or undefined when nothing is due.
*/
function backlogNotice(index, retentionDays = 30) {
	const { stale } = index;
	if (stale.length === 0) return void 0;
	const first = stale[0] ?? "";
	const last = stale[stale.length - 1] ?? "";
	const window = stale.length === 1 ? first : `${first} 至 ${last}`;
	return [
		`### 待提炼的工作日志：${stale.length} 天，${window}`,
		`这些日志已超过 ${retentionDays} 天。动手之前先处理，把事情一次做完：`,
		`1. memory_journal（action=read，since=${first}，until=${last}）取出全部内容，`,
		"   一次读不完就按日期分段再读，直到这些日期都看完。",
		"2. 把其中仍然成立的内容并进记忆：项目约定、架构决策及理由 → memory_update（scope=project）；",
		"   排障结论、外部服务约束、可复用的做法 → memory_update（scope=brain）。已经过时的直接丢弃。",
		"3. 写完再 memory_journal（action=retire，dates=上面那些日期）删掉，并把这些日志的去向如实告诉用户。",
		"判断标准：一条事实如果不再成立，就不该进记忆；如果只对某一天有意义，也不该进记忆。",
		"如果这批日志确实没有任何值得长期保留的内容，就跳过第 2 步、直接 retire，并在回复里说明它们是空流水。"
	].join("\n");
}
/**
* Render the hot memory one Agent should receive.
*
* The wrapper states the authority rule explicitly: memory is background fact,
* and live evidence wins. Without it a stale line reads like a current order.
*
* The result is never empty: the write checklist stands on its own, and a fresh
* install with no memory yet is exactly the case that needs to be told how to
* start one.
*
* The backlog notice rides the same message because it is the one thing about
* the journal the model cannot discover by itself: the journal lives on disk and
* nothing else in the prompt mentions its age. It costs nothing on a normal step
* — it is appended only when the index finds stale days, and the whole section
* is re-sent only when the model cannot see a previous copy.
* @param store - the hot store.
* @param backlog - the distillation notice, when one is due.
* @returns the prompt text.
*/
function memorySectionText(store, backlog) {
	const body = renderHotMemory(store.readAllSync());
	const head = body === "" ? ["目前还没有保存任何长期记忆。"] : [
		"以下是你保存的长期记忆，作为背景事实注入。",
		"它们可能已经过时：当前用户输入、代码现状和实时验证永远优先；",
		"不要仅凭记忆断言代码或环境的状态。",
		"",
		body
	];
	const tail = backlog === void 0 ? [
		RECALL_CHECK_TEXT,
		"",
		WRITE_CHECK_TEXT,
		"",
		distillationRules()
	] : [
		backlog,
		"",
		RECALL_CHECK_TEXT,
		"",
		WRITE_CHECK_TEXT,
		"",
		distillationRules()
	];
	return [
		...head,
		"",
		...tail
	].join("\n");
}
/**
* Whether the model can still see a previously injected snapshot.
*
* A committed memory message counts as visible when its position is still on
* the surface. When the caller cannot name the surface, every committed message
* counts: reporting "visible" costs at most one skipped refresh, while guessing
* "gone" re-injects the whole document on every step.
* @param seen - memory messages the session committed.
* @param surface - positions still on the model-visible surface, when known.
* @returns true when at least one snapshot remains visible.
*/
function hasVisibleSnapshot(seen, surface) {
	if (surface === void 0) return seen.length > 0;
	return seen.some((message) => surface.has(message.seq));
}
/**
* Build the plugin.
* @param deps - host services and the hot store.
* @returns lifecycle hooks and tool registration.
*/
function createMemoryPlugin(deps) {
	const tracked = /* @__PURE__ */ new Map();
	return {
		onAgentCreated(sessionId, cwd) {
			tracked.set(sessionId, { projectRoot: resolveProjectRoot(cwd) });
		},
		onPreStep(sessionId, seen, surface) {
			if (!tracked.has(sessionId)) return void 0;
			if (deps.inject === false) return void 0;
			let text;
			try {
				const backlog = hasVisibleSnapshot(seen, surface) || deps.projectRoot === void 0 ? void 0 : backlogNotice(journalIndexSync(deps.projectRoot, /* @__PURE__ */ new Date()));
				text = memorySectionText(deps.store, backlog);
			} catch (error) {
				deps.logger.warn(`memory: hot memory unavailable for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
			if (text === "") return void 0;
			if (hasVisibleSnapshot(seen, surface)) return void 0;
			return memoryMessage(text);
		},
		async onTurnStopping(sessionId, turnId, signals, evidence) {
			if (deps.extraction === void 0) return;
			if (!isSubstantive(signals)) return;
			await deps.extraction.run({
				...evidence,
				sessionId,
				turnId
			});
		},
		onAgentDisposed(sessionId) {
			tracked.delete(sessionId);
		},
		registerTools() {
			if (deps.registerTool === void 0) return;
			registerMemoryTools({
				store: deps.store,
				logger: deps.logger,
				...deps.projectRoot === void 0 ? {} : { projectRoot: deps.projectRoot },
				...deps.brain === void 0 ? {} : { brain: deps.brain },
				...deps.history === void 0 ? {} : { history: deps.history },
				registerTool: deps.registerTool
			});
		},
		isTracked(sessionId) {
			return tracked.has(sessionId);
		}
	};
}
/**
* Schema mirroring {@link Config}.
*
* The name is load-bearing: the loader validates a row's `config` against the
* plugin's exported `Config` and nothing else. Under any other name the schema
* is never applied, `apply()` receives `undefined`, and the row fails at its
* first field read. `ConfigSchema` stays exported as the same object for
* existing callers.
*/
const Config = z.object({
	enabled: z.boolean().default(true).description("是否启用记忆编排"),
	hotMemoryEnabled: z.boolean().default(true).description("是否在新会话自动注入热记忆"),
	coldMemoryEnabled: z.boolean().default(false).description("是否启用 Hindsight 知识库（排障结论、决策、成果；需要先配置）"),
	autoExtractionEnabled: z.boolean().default(false).description("实质回合结束后是否自动提取（默认关闭：由主模型用 memory_update 自行记录，避免每轮一次冷调用）"),
	userCharLimit: z.number().default(DEFAULT_USER_CHAR_LIMIT).description("用户热记忆字符上限"),
	projectCharLimit: z.number().default(DEFAULT_PROJECT_CHAR_LIMIT).description("项目热记忆字符上限"),
	hindsightUrl: z.string().description("Hindsight 服务地址"),
	hindsightBankId: z.string().description("Hindsight bank 名称"),
	machine: z.string().description("本机名称，仅在事实确实只对某台机器成立时作为标签回退")
});
/** Back-compat alias: both names are the same schema object. */
const ConfigSchema = Config;
/**
* Resolve the user memory root from the harness home.
* @param env - environment carrying `DSH_HOME`.
* @param home - operating-system home.
* @returns the memory root.
*/
function userMemoryRoot(env, home = homedir()) {
	const configured = env.DSH_HOME?.trim();
	const base = configured !== void 0 && configured !== "" ? configured : join(home, ".dsh");
	return join(base, "memory");
}
/**
* Apply one extracted candidate to the right store.
* @param store - the hot store.
* @param brain - the brain port, when configured.
* @param candidate - the candidate to apply.
* @param evidence - the turn it came from.
*/
async function applyCandidate(store, brain, candidate, evidence) {
	if (candidate.scope === "brain") {
		if (brain === void 0) throw new Error("brain memory is not configured");
		if (candidate.supersedes !== void 0 && candidate.supersedes.trim() !== "") {
			const patched = await brain.patch({
				match: candidate.supersedes,
				text: candidate.text
			});
			if (patched.status !== "patched") throw new Error(patched.detail);
			return;
		}
		const outcome = await brain.retain({
			text: candidate.text,
			scope: "brain",
			kind: candidate.kind ?? "note",
			...candidate.machine === void 0 ? {} : { machine: candidate.machine }
		});
		if (!outcome.accepted) throw new Error(outcome.detail);
		return;
	}
	const scope = candidate.scope;
	const operation = candidate.supersedes === void 0 ? {
		operation: "add",
		section: candidate.section,
		text: candidate.text
	} : {
		operation: "patch",
		section: candidate.section,
		match: candidate.supersedes,
		text: candidate.text
	};
	await store.update(scope, operation);
}
/**
* Read an optional service without declaring it in `inject`.
*
* Reading `ctx.sessionQuery` directly is not the same thing: cordis resolves
* service properties through a proxy that throws `cannot get property ... without
* inject` when the entry never declared the dependency. The throw lands inside
* `agent/created`, which the registry awaits, so session creation fails instead
* of the optional feature switching itself off. `ctx.get()` is the documented
* unchecked read and returns `undefined` when nothing provides the service.
*
* @param ctx - the plugin context.
* @param name - the service name.
* @returns the live service instance, or `undefined` when unavailable.
*/
function optionalService(ctx, name) {
	const service = ctx.get(name);
	return service === void 0 || service === null ? void 0 : service;
}
/**
* The card's configuration document, from the config this row is running under.
* @param config - resolved plugin configuration.
* @returns what the card renders.
*/
function cardConfig(config) {
	return {
		enabled: config.enabled !== false,
		hotMemoryEnabled: config.hotMemoryEnabled !== false,
		coldMemoryEnabled: config.coldMemoryEnabled === true,
		autoExtractionEnabled: config.autoExtractionEnabled !== false,
		...config.hindsightUrl === void 0 || config.hindsightUrl.trim() === "" ? {} : { hindsightUrl: config.hindsightUrl.trim() },
		...config.hindsightBankId === void 0 || config.hindsightBankId.trim() === "" ? {} : { hindsightBankId: config.hindsightBankId.trim() },
		...config.machine === void 0 || config.machine.trim() === "" ? {} : { machine: config.machine.trim() }
	};
}
/**
* The files the row writes, for the card's "where is this going" lines.
* @param env - environment carrying `DSH_HOME`.
* @param cwd - the directory the memory row's host process is working in.
* @returns both roots, and whether Git would commit the project one.
*/
function cardPaths(env, cwd = process.cwd()) {
	const userMemory = userMemoryRoot(env);
	const projectRoot = resolveProjectRoot(cwd);
	if (!isInsideGitWorkTree(projectRoot)) return { userMemory };
	const projectMemory = join(projectRoot, PROJECT_MEMORY_DIR);
	return {
		userMemory,
		projectMemory,
		projectUntracked: !isGitIgnored(projectMemory, projectRoot)
	};
}
/**
* Count the turns the extraction ledger has recorded.
*
* A missing ledger is zero — the ordinary state before the first extraction —
* and an unreadable one is also zero: the card's line says "none yet", which is
* true enough, and a broken state file must not blank the whole card.
* @param userRoot - the user memory root.
* @returns how many turns are recorded.
*/
async function countExtractions(userRoot) {
	try {
		const parsed = JSON.parse(await readFile(extractionLedgerPath(userRoot), "utf8"));
		return typeof parsed === "object" && parsed !== null ? Object.keys(parsed).length : 0;
	} catch {
		return 0;
	}
}
/**
* Persist one configuration change through DSH's own config editor.
*
* The profile patch belongs to the user, so this never edits it directly: the
* editor keeps the rest of the file, validates the candidate, serializes the
* write against other profile changes, and applies it through the normal Loader
* path. A rejection comes back as a reason the card shows, never as a silent
* success.
* @param ctx - the memory row's context.
* @param update - the fields to change.
* @param running - the configuration this row is running under, used to fill in
* whichever half of the endpoint the update leaves alone.
* @returns `undefined` on success, or why the write was refused.
*/
async function saveCardConfig(ctx, update, running) {
	const editor = ctx.get("configEditor");
	const entry = ctx.fiber?.entry;
	if (editor === void 0 || entry === void 0) return "this profile cannot persist plugin configuration";
	const refusal = "hindsightUrl" in update || "hindsightBankId" in update || update["coldMemoryEnabled"] === true ? await verifyEndpoint(update, running) : void 0;
	if (refusal !== void 0) return refusal;
	try {
		await editor.edit(entry, (current) => {
			const next = { ...current };
			if ("hindsightUrl" in update) {
				const url = normalizeHindsightUrl(update.hindsightUrl);
				if (url === "") delete next["hindsightUrl"];
				else next["hindsightUrl"] = url;
			}
			if ("hindsightBankId" in update) {
				const bank = update.hindsightBankId.trim();
				if (bank === "") delete next["hindsightBankId"];
				else next["hindsightBankId"] = bank;
			}
			for (const field of [
				"enabled",
				"hotMemoryEnabled",
				"coldMemoryEnabled",
				"autoExtractionEnabled"
			]) {
				const value = update[field];
				if (typeof value === "boolean") next[field] = value;
			}
			return next;
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return message.includes("overridden by a home patch") ? `${message}。这通常说明同一个 id 在 ~/.dsh/cordis.patch.yml 或启动参数里也配了 config，需要先去掉那一层。` : message;
	}
}
/**
* Check the endpoint a pending edit would leave configured.
*
* The values in the update win over the running config, because the user may be
* changing only the bank or only the address: either way the pair that ends up
* saved is what has to work.
* @param update - the pending edit.
* @param running - the configuration this row is running under.
* @returns `undefined` when the endpoint answers, or the reason it does not.
*/
async function verifyEndpoint(update, running) {
	const current = cardConfig(running);
	const url = normalizeHindsightUrl("hindsightUrl" in update ? update.hindsightUrl : current.hindsightUrl ?? "");
	if (url === "") return void 0;
	const bank = ("hindsightBankId" in update ? update.hindsightBankId : current.hindsightBankId ?? "").trim();
	return probeHindsight(url, bank === "" ? DEFAULT_HINDSIGHT_BANK : bank);
}
/**
* Mount the card's route, when this profile serves a browser at all.
* @param ctx - the memory row's context.
* @param config - resolved plugin configuration.
*/
function registerCardRoute(ctx, config) {
	ctx.inject(["webServer"], (webCtx) => {
		registerMemoryStatusRoute(webCtx, {
			config: () => cardConfig(config),
			paths: () => cardPaths(process.env),
			extractionCount: () => countExtractions(userMemoryRoot(process.env)),
			save: async (update) => saveCardConfig(ctx, update, config)
		}, createMemoryKey());
	});
}
/**
* Cordis entry point.
* @param ctx - the plugin context.
* @param config - resolved plugin configuration.
*/
function apply(ctx, config) {
	registerCardRoute(ctx, config);
	if (config.enabled === false) return;
	const logger = {
		warn: (message) => ctx.logger.warn(`dsh-memory: ${message}`),
		info: (message) => ctx.logger.info(`dsh-memory: ${message}`)
	};
	ctx.on("agent/created", (({ agent }) => {
		const cwd = agent.session.header.cwd ?? process.cwd();
		const projectRoot = resolveProjectRoot(cwd);
		const userRoot = userMemoryRoot(process.env);
		const store = new HotStore({
			projectRoot,
			userRoot,
			...config.userCharLimit === void 0 ? {} : { userCharLimit: config.userCharLimit },
			...config.projectCharLimit === void 0 ? {} : { projectCharLimit: config.projectCharLimit }
		});
		const brain = config.coldMemoryEnabled === true && config.hindsightUrl !== void 0 ? new HindsightAdapter({
			baseUrl: config.hindsightUrl,
			bankId: config.hindsightBankId ?? "coding",
			machine: readMachineName(process.env, hostname()),
			projectId: basename(projectRoot)
		}) : void 0;
		const sessionQuery = optionalService(ctx, "sessionQuery");
		const history = sessionQuery === void 0 ? void 0 : new SessionHistoryAdapter(sessionQuery);
		const extraction = config.autoExtractionEnabled !== true ? void 0 : new ExtractionRunner({
			ledger: new ExtractionLedger(extractionLedgerPath(userRoot)),
			model: new LlmExtractor({
				llm: agent.ctx.llm,
				selection: () => agent.model.current()
			}),
			readExisting: async () => {
				return (await store.readAll()).map((part) => part.markdown).join("\n").slice(0, 4e3);
			},
			apply: async (candidate, evidence) => applyCandidate(store, brain, candidate, evidence),
			logger
		});
		const plugin = createMemoryPlugin({
			store,
			registerTool: (tool) => agent.ctx.tools.register(tool),
			logger,
			projectRoot,
			inject: config.hotMemoryEnabled !== false,
			...brain === void 0 ? {} : { brain },
			...history === void 0 ? {} : { history },
			...extraction === void 0 ? {} : { extraction }
		});
		plugin.onAgentCreated(agent.id, cwd);
		plugin.registerTools();
		if (extraction !== void 0) agent.ctx.on("agent/turn-stopping", ((payload) => {
			handleTurnStopping(agent, plugin, store, payload.turn, history, logger);
		}));
		agent.ctx.on("agent/pre-step", ((payload, next) => {
			return withHotMemory(agent, plugin, payload, next, logger);
		}));
		agent.ctx.on("agent/disposed", () => {
			plugin.onAgentDisposed(agent.id);
		});
	}));
}
/**
* Read the plain text of any message content shape.
* @param content - message content.
* @returns concatenated text.
*/
function stagedText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => typeof block === "object" && block !== null && "text" in block ? String(block.text) : "").join("");
}
/**
* Collect the memory messages this session has already been given.
*
* Read from the committed log rather than kept in a per-Agent field: DSH
* replays history on resume, and a field would be empty after a restart and
* re-inject memory the conversation already contains.
*
* A `user/message` event carries the message itself under `data` (`content`,
* `source`, `role`, `id`) — NOT nested under `data.message`, which is how the
* turn collector reads it. Reading the nested shape alone yields no text at
* all, and the deduplication then never matches, so every step re-injects.
* The position travels with the text because visibility, not content, decides
* whether another copy is worth its tokens: compaction shadows a range by
* appending a replacement, leaving the committed event in the log while
* dropping it from the surface.
* @param session - the Agent's session.
* @returns every message this row produced, with its log position.
*/
function seenMemoryMessages(session) {
	const messages = [];
	for (const raw of readEvents(session)) {
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type !== "user/message") continue;
		const data = event.data;
		if (data === void 0) continue;
		const nested = data.message;
		if ((nested?.source ?? data.source)?.kind !== "dsh-memory") continue;
		const text = stagedText(nested?.content ?? data.content);
		if (text === "") continue;
		messages.push({
			seq: typeof event.seq === "number" ? event.seq : -1,
			text
		});
	}
	return messages;
}
/**
* Append hot memory to one step, reporting failures without blocking the step.
* @param agent - the Agent proposing the step.
* @param plugin - the memory plugin.
* @param payload - the pre-step payload.
* @param next - the rest of the waterfall.
* @param logger - diagnostic sink.
* @returns the decision the loop should act on.
*/
async function withHotMemory(agent, plugin, payload, next, logger) {
	const decision = await next();
	if (decision.kind === "reject") return decision;
	try {
		const injected = plugin.onPreStep(agent.id, seenMemoryMessages(payload.agent.session), surfacePositions(payload.agent.session));
		if (injected === void 0) return decision;
		return {
			...decision,
			messages: [...decision.messages, injected]
		};
	} catch (error) {
		logger.warn(`memory: step ${payload.turn}.${payload.step} injection skipped: ${error instanceof Error ? error.message : String(error)}`);
		return decision;
	}
}
/**
* Read the event positions the model can currently see.
*
* `Session.surface.nodes` is the message-producing view in model order, so a
* committed memory message whose position is absent has been shadowed by
* compaction even though the log still holds it. A session without a surface
* (an older stub, or a test double) answers `undefined`, which makes every
* committed message count as visible.
* @param session - the Agent's session.
* @returns the visible positions, or undefined when the session exposes none.
*/
function surfacePositions(session) {
	const nodes = session.surface?.nodes;
	if (!Array.isArray(nodes)) return void 0;
	return new Set(nodes.filter((node) => typeof node === "number"));
}
/**
* Read one turn's committed events.
*
* An unreadable log answers an empty list — extraction then classifies the
* turn as having produced nothing, which costs one skipped turn instead of
* breaking the one that just finished.
* @param session - the closing Agent's session.
* @returns the committed events, oldest first.
*/
function readEvents(session) {
	try {
		return session.snapshotEvents() ?? [];
	} catch {
		return [];
	}
}
/**
* The `source.kind` a real user message carries.
*
* Everything else on the surface is an injection: `agent-instructions`,
* `runtime-context`, `skill-catalog`, `time-context`, `dsh-memory`, and one
* `plugin:<id>` per contributing plugin. A `compact-checkpoint` is a summary of
* text the user already wrote, so counting it as fresh input would file the
* same words twice.
*/
const HUMAN_SOURCE_KIND = "user";
/**
* Whether a `user/message` event is something the user actually typed.
*
* An absent `source` counts as human. Every injection DSH writes declares its
* kind — that declaration is how the surface distinguishes it — so a message
* with none is the plain shape of a user turn. Deciding the other way would
* drop the user's own words, which is the more expensive mistake.
* @param data - the event's `data` payload.
* @returns true for a real user turn, false for a declared injection.
*/
function isHumanMessage(data) {
	const source = data["message"]?.source ?? data["source"];
	if (source === void 0) return true;
	return source.kind === HUMAN_SOURCE_KIND;
}
/**
* The position where the closing turn begins.
*
* `user/message` events carry no `turn` field — only `assistant/message`,
* `tool/call` and `tool/result` do — so filtering user text by `data.turn`
* silently matched nothing and every extraction re-read the whole conversation
* from its first word. `turn/start` does carry the number, which makes it the
* one reliable boundary in the log.
* @param events - the committed events, oldest first.
* @param turn - the turn being closed.
* @returns the `turn/start` position, or undefined when the log has no marker.
*/
function turnStartPosition(events, turn) {
	let position;
	for (let index = 0; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type === "turn/start" && event.data?.turn === turn) position = index;
	}
	return position;
}
/**
* Collect what one closing turn actually produced.
*
* The signal set is derived from the session log rather than from model
* self-report: a turn "did work" when its successful tool calls include a
* writer, or when the user stated a rule that the caller already flagged.
*
* A `tool/result` carries no tool name of its own — it names a `callId` that
* the matching `tool/call` declared — so the call ids are collected in the
* same pass. A result whose call event predates the snapshot is left unnamed
* rather than guessed: an unnamed tool would be neither a writer nor
* evidence of work.
* @param agent - the closing Agent.
* @param turn - the turn number about to close.
* @returns signals plus the bounded evidence the extractor needs.
*/
async function collectTurn(agent, turn) {
	const events = readEvents(agent.session);
	const userParts = [];
	const assistantParts = [];
	const toolDigest = [];
	const succeededTools = [];
	/** Tool name per call id, from the `tool/call` events of this turn. */
	const callNames = /* @__PURE__ */ new Map();
	const boundary = turnStartPosition(events, turn);
	for (let index = 0; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		const data = event.data;
		if (data === void 0) continue;
		if (typeof data["turn"] === "number" && data["turn"] !== turn) continue;
		const message = data["message"];
		if (event.type === "user/message") {
			if ((boundary === void 0 || index >= boundary) && isHumanMessage(data)) userParts.push(textOf(message?.content ?? data["content"]));
		}
		if (event.type === "assistant/message") assistantParts.push(textOf(message?.content));
		if (event.type === "tool/call") {
			const callId = data["callId"];
			const name = data["name"];
			if (typeof callId === "string" && typeof name === "string") callNames.set(callId, name);
		}
		if (event.type === "tool/result") {
			if (message?.isError === true) continue;
			const callId = message?.toolCallId;
			const name = typeof callId === "string" ? callNames.get(callId) : void 0;
			if (name === void 0) continue;
			succeededTools.push(name);
			toolDigest.push(`${name}: ${textOf(message?.content).slice(0, 200)}`);
		}
	}
	const filesChanged = succeededTools.some((tool) => WRITE_TOOLS.has(tool));
	const userText = userParts.join("\n");
	const cwd = agent.session.header.cwd ?? process.cwd();
	return {
		signals: {
			succeededTools,
			filesChanged,
			userStatedRule: STATED_RULE.some((marker) => userText.includes(marker)),
			producedText: assistantParts.join("").trim() !== "",
			completed: true
		},
		evidence: {
			cwd,
			projectRoot: resolveProjectRoot(cwd),
			machine: readMachineName(process.env, hostname()),
			userText: userText.slice(0, EVIDENCE_LIMITS.userText),
			assistantText: assistantParts.join("\n").slice(0, EVIDENCE_LIMITS.assistantText),
			toolDigest: toolDigest.slice(0, 40),
			existingMemory: ""
		}
	};
}
/**
* Phrases in which a user restates a rule rather than asks for work.
*
* Deliberately whole sentences and unambiguous markers only: this signal buys
* an extraction call, so a false positive spends money on ordinary chat.
*/
const STATED_RULE = [
	"记住",
	"以后都",
	"今后都",
	"一律",
	"每次都",
	"不要再",
	"不准",
	"禁止",
	"永远不"
];
/**
* Read the plain text of any message content shape.
* @param content - message content.
* @returns concatenated text.
*/
function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => typeof block === "object" && block !== null && "text" in block ? String(block.text) : "").join("");
}
/**
* Handle a closing turn end to end, reporting failures without reopening it.
* @param agent - the closing Agent.
* @param plugin - the memory plugin.
* @param store - the hot store, used to snapshot existing memory.
* @param turn - the closing turn number.
* @param history - optional history port (unused here; kept for symmetry).
* @param logger - diagnostic sink.
*/
async function handleTurnStopping(agent, plugin, store, turn, history, logger) {
	try {
		const { signals, evidence } = await collectTurn(agent, turn);
		if (!isSubstantive(signals)) return;
		const existing = (await store.readAll()).map((part) => part.markdown).join("\n");
		await plugin.onTurnStopping(agent.id, turn, signals, {
			...evidence,
			existingMemory: existing
		});
	} catch (error) {
		logger.warn(`memory: turn ${turn} extraction skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
}
//#endregion
export { AGENT_SECTION, Config, ConfigSchema, DEFAULT_HINDSIGHT_BANK, DEFAULT_JOURNAL_CHAR_BUDGET, DEFAULT_JOURNAL_RETENTION_DAYS, DEFAULT_PROJECT_CHAR_LIMIT, DEFAULT_USER_CHAR_LIMIT, EMPTY_MEMORY_DOCUMENT, EXTRACTION_POLICY_VERSION, EXTRACTION_PURPOSE, ExtractionLedger, ExtractionRunner, HindsightAdapter, HotStore, JOURNAL_DIR_NAME, JOURNAL_ENTRY_CHAR_LIMIT, LlmExtractor, MEMORY_KEY_HEADER, MEMORY_SECTION_NAME, MEMORY_SOURCE_KIND, MEMORY_STATUS_PATH, PROJECT_MEMORY_DIR, SessionHistoryAdapter, appendEntry, appendJournal, apply, brainTags, cardConfig, cardPaths, classifySection, collectTurn, countExtractions, createMemoryKey, entryText, eventText, extractionKey, extractionLedgerPath, hasVisibleSnapshot, ignoreHint, isGitIgnored, isInsideGitWorkTree, isJournalFile, isMemoryCardUpdate, isSubstantive, journalDate, journalDirFor, journalFilePath, journalIndexSync, listJournalDates, memoryFilePathFor, memoryJournalTool, memoryMessage, memoryRecallTool, memoryStatusHandler, memoryUpdateTool, memoryWriteHeaders, name, normalizeHindsightUrl, parseCandidates, parseMemoryDocument, patchEntry, probeHindsight, protectedSections, readJournal, readMachineName, registerMemoryStatusRoute, registerMemoryTools, removeEntry, renderHotMemory, renderJournalEntry, renderMemoryDocument, resolveProjectRoot, retireJournalDays, saveCardConfig, seenMemoryMessages, sessionSearchTool, splitJournalEntries, supersedeEntry, visibleText, withHotMemory };
