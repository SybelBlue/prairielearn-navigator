import * as fs from "node:fs";
import * as path from "node:path";
import Ajv, { ValidateFunction } from "ajv";
import { isCommitSha, IsoDate, PlVersion, today } from "./plVersion";

export type SchemaName =
  | "infoCourse"
  | "infoCourseInstance"
  | "infoAssessment"
  | "infoQuestion"
  | "infoElementCourse"
  | "infoElementExtension";

const repo = "PrairieLearn/PrairieLearn";
/** Where schemas live in the PL repo, newest layout first. */
const schemaDirs = [
  "apps/prairielearn/src/schemas/schemas", // since 2023-05-01
  "schemas/schemas",
];
const schemaCacheDirectory = /^(?:[0-9a-f]{40}|master-\d{4}-\d{2}-\d{2})$/;
const retryDelayMs = 5 * 60_000;

/** Removes the files Navigator owns without disturbing other cache contents. */
export function clearSchemaCache(cacheDir: string) {
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw e;
  }
  for (const entry of entries) {
    if (entry === "refs.json" || entry === "element-metadata" || schemaCacheDirectory.test(entry)) {
      fs.rmSync(path.join(cacheDir, entry), { recursive: true, force: true });
    }
  }
}

/** A PL version pinned to something fetchable and cacheable. */
interface ResolvedVersion {
  /** Cache subdirectory name. */
  key: string;
  /** Git ref to fetch raw files from. */
  ref: string;
  /** Human-readable, used in diagnostic messages. */
  label: string;
}

export interface LoadedSchema {
  validate: ValidateFunction;
  label: string;
}

interface BuiltinElement { name: string; docs: string }
export type BuiltinElements = ReadonlyMap<string, BuiltinElement>;

type Fetch = (url: string, init?: { headers?: Record<string, string> }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>;

export interface SchemaStoreOptions {
  cacheDir: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: Fetch;
  /** Raises the GitHub API rate limit for date versions. */
  githubToken?: string;
}

/**
 * Fetches PrairieLearn's JSON schemas for a given PL version and caches them
 * on disk as `<cacheDir>/<sha | master-YYYY-MM-DD>/<name>.json`.
 *
 * Failures never throw: `get` resolves to undefined and the reason is
 * recorded once in `problems`, so callers can report it a single time.
 */
export class SchemaStore {
  readonly problems = new Set<string>();
  private readonly fetch: Fetch;
  private readonly loading = new Map<string, Promise<LoadedSchema | undefined>>();
  private readonly resolving = new Map<PlVersion, Promise<ResolvedVersion | undefined>>();
  private readonly elements = new Map<PlVersion, Promise<BuiltinElements | undefined>>();
  private readonly elementRetryAt = new Map<PlVersion, number>();
  private readonly resolutionRetryAt = new Map<PlVersion, number>();

  constructor(private readonly options: SchemaStoreOptions) {
    this.fetch = options.fetch ?? (globalThis.fetch as Fetch);
  }

  get cacheDir(): string {
    return this.options.cacheDir;
  }

  getElements(version: PlVersion): Promise<BuiltinElements | undefined> {
    const retryAt = this.elementRetryAt.get(version);
    if (retryAt !== undefined && Date.now() >= retryAt) {
      this.elements.delete(version); this.elementRetryAt.delete(version);
    }
    let pending = this.elements.get(version);
    if (!pending) {
      pending = this.loadElements(version).then((result) => {
        if (!result?.complete && this.elements.get(version) === pending) {
          this.elementRetryAt.set(version, this.resolutionRetryAt.get(version) ?? Date.now() + retryDelayMs);
        }
        return result?.catalog;
      });
      this.elements.set(version, pending);
    }
    return pending;
  }

  private async loadElements(version: PlVersion): Promise<{ catalog: BuiltinElements; complete: boolean } | undefined> {
    try {
      const resolved = await this.resolve(version);
      if (!resolved) { return; }
      const file = path.join(this.options.cacheDir, resolved.key, "elements.json");
      if (fs.existsSync(file)) {
        const entries: unknown = JSON.parse(await fs.promises.readFile(file, "utf8"));
        if (!Array.isArray(entries) || !entries.every((entry) =>
          Array.isArray(entry) && typeof entry[0] === "string" &&
          typeof entry[1]?.name === "string" && typeof entry[1]?.docs === "string"
        )) { throw new Error("invalid cached element catalog"); }
        return { catalog: new Map(entries), complete: true };
      }
      const headers: Record<string, string> = { accept: "application/vnd.github+json" };
      if (this.options.githubToken) { headers.authorization = `Bearer ${this.options.githubToken}`; }
      const listing = async (dir: string): Promise<{ name: string; sha: string; type: string }[] | undefined> => {
        const response = await this.fetch(`https://api.github.com/repos/${repo}/contents/${dir}?ref=${resolved.ref}`, { headers });
        if (response.status === 404) { return; }
        if (!response.ok) { throw new Error(`GitHub returned HTTP ${response.status}`); }
        const result = await response.json();
        if (!Array.isArray(result)) { throw new Error("invalid element directory listing"); }
        return result;
      };
      let directory = "apps/prairielearn/elements";
      let entries = await listing(directory);
      if (!entries) { directory = "elements"; entries = await listing(directory); }
      if (!entries) { throw new Error("built-in element directory not found"); }
      let complete = true;
      const docs = await listing("docs/elements").catch((error) => {
        complete = false;
        this.problems.add(`could not load element documentation listing for PL ${version}: ${error}`);
        return []; // Keep canonical names and link to the documentation index.
      });
      const pages = new Set(docs?.filter((e) => e.type === "file").map((e) => e.name));
      const out = new Map<string, BuiltinElement>();
      const directories = entries.filter((entry) => entry.type === "dir" && /^[\w-]+$/.test(entry.name) && /^[0-9a-f]{40}$/.test(entry.sha));
      for (let i = 0; i < directories.length; i += 4) {
        await Promise.all(directories.slice(i, i + 4).map(async ({ name, sha }) => {
          try {
            const metadataFile = path.join(this.options.cacheDir, "element-metadata", `${sha}.json`);
            let info: { additionalNames?: unknown };
            if (fs.existsSync(metadataFile)) {
              info = JSON.parse(await fs.promises.readFile(metadataFile, "utf8"));
            } else {
              const response = await this.fetch(`https://raw.githubusercontent.com/${repo}/${resolved.ref}/${directory}/${name}/info.json`);
              if (response.status === 404) { return; } // PL also skips folders without info.json.
              if (!response.ok) { throw new Error(`could not load ${name}: HTTP ${response.status}`); }
              info = await response.json() as typeof info;
              if (!info || typeof info !== "object" || Array.isArray(info)) { throw new Error(`invalid metadata for ${name}`); }
              try {
                await fs.promises.mkdir(path.dirname(metadataFile), { recursive: true });
                await fs.promises.writeFile(metadataFile, JSON.stringify(info));
              } catch { /* A read-only cache must not disable analysis. */ }
            }
            const page = name === "pl-drawing" ? "pl-drawing/index.md"
              : pages.has(`${name}.md`) ? `elements/${name}.md`
              : docs ? "elements/index.md" : "elements.md";
            const url = version === "latest"
              ? `https://docs.prairielearn.com/${page.replace(/(?:index)?\.md$/, "")}`
              : `https://github.com/${repo}/blob/${resolved.ref}/docs/${page}`;
            const element = { name, docs: url };
            const aliases = Array.isArray(info.additionalNames) ? info.additionalNames.filter((n): n is string => typeof n === "string") : [];
            for (const key of [name, ...aliases]) {
              out.set(key, element);
              out.set(key.replaceAll("-", "_"), element);
            }
          } catch (error) {
            complete = false;
            this.problems.add(`could not load built-in element ${name} for PL ${version}: ${error}`);
          }
        }));
      }
      if (complete) {
        try {
          await fs.promises.mkdir(path.dirname(file), { recursive: true });
          await fs.promises.writeFile(file, JSON.stringify([...out]));
        } catch { /* Cache failures are nonfatal. */ }
      }
      return { catalog: out, complete };
    } catch (error) {
      this.problems.add(`could not load built-in element catalog for PL ${version}: ${error}`);
      return;
    }
  }

  get(name: SchemaName, version: PlVersion): Promise<LoadedSchema | undefined> {
    const key = `${version}\0${name}`;
    let pending = this.loading.get(key);
    if (!pending) {
      pending = this.load(name, version);
      this.loading.set(key, pending);
    }
    return pending;
  }

  private async load(
    name: SchemaName,
    version: PlVersion
  ): Promise<LoadedSchema | undefined> {
    const resolved = await this.resolve(version);
    if (!resolved) {
      return undefined;
    }
    const text = await this.schemaText(name, resolved);
    if (text === undefined) {
      return undefined;
    }
    try {
      // A fresh instance per schema: PL's schemas may share an $id across files
      // strict: false tolerates any non-standard keywords PL adds
      const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
      return { validate: ajv.compile(JSON.parse(text)), label: resolved.label };
    } catch (e) {
      this.problems.add(`could not compile ${name} schema for PL ${resolved.label}: ${e}`);
      return undefined;
    }
  }

  private resolve(version: PlVersion): Promise<ResolvedVersion | undefined> {
    const retryAt = this.resolutionRetryAt.get(version);
    if (retryAt !== undefined && Date.now() >= retryAt) {
      this.resolving.delete(version); this.resolutionRetryAt.delete(version);
    }
    let pending = this.resolving.get(version);
    if (!pending) {
      pending = this.resolveUncached(version).then((result) => {
        if (!result && this.resolving.get(version) === pending) { this.resolutionRetryAt.set(version, Date.now() + retryDelayMs); }
        return result;
      });
      this.resolving.set(version, pending);
    }
    return pending;
  }

  private async resolveUncached(
    version: PlVersion
  ): Promise<ResolvedVersion | undefined> {
    if (isCommitSha(version)) {
      return { key: version, ref: version, label: version.slice(0, 7) };
    }
    if (version === "latest") {
      // Refreshed daily without the rate-limited GitHub API
      const date = today();
      return { key: `master-${date}`, ref: "master", label: `latest (${date})` };
    }
    const sha = this.readRefs()[version] ?? (await this.lookupSha(version));
    if (!sha) {
      return undefined;
    }
    return { key: sha, ref: sha, label: `${version} (${sha.slice(0, 7)})` };
  }

  /** Last commit on master at or before the end of `date` (UTC). */
  private async lookupSha(date: IsoDate): Promise<string | undefined> {
    const url =
      `https://api.github.com/repos/${repo}/commits` +
      `?sha=master&until=${date}T23:59:59Z&per_page=1`;
    const headers: Record<string, string> = { accept: "application/vnd.github+json" };
    if (this.options.githubToken) {
      headers.authorization = `Bearer ${this.options.githubToken}`;
    }
    try {
      const res = await this.fetch(url, { headers });
      if (!res.ok) {
        const hint = res.status === 403 || res.status === 429
          ? " (rate limited; set GITHUB_TOKEN or pin a commit sha)"
          : "";
        this.problems.add(`could not resolve PL version ${date}: GitHub API returned ${res.status}${hint}`);
        return undefined;
      }
      const commits = (await res.json()) as { sha?: string }[];
      const sha = commits[0]?.sha;
      if (!sha) {
        this.problems.add(`no PrairieLearn commit found on or before ${date}`);
        return undefined;
      }
      this.writeRefs({ ...this.readRefs(), [date]: sha });
      return sha;
    } catch (e) {
      this.problems.add(`could not resolve PL version ${date} (offline?): ${e}`);
      return undefined;
    }
  }

  private async schemaText(
    name: SchemaName,
    resolved: ResolvedVersion
  ): Promise<string | undefined> {
    const dir = path.join(this.options.cacheDir, resolved.key);
    const file = path.join(dir, `${name}.json`);
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, "utf-8");
    }

    let lastStatus: string = "";
    for (const schemaDir of schemaDirs) {
      const url = `https://raw.githubusercontent.com/${repo}/${resolved.ref}/${schemaDir}/${name}.json`;
      try {
        const res = await this.fetch(url);
        if (res.ok) {
          const text = await res.text();
          this.writeCache(dir, file, text, resolved);
          return text;
        }
        lastStatus = `HTTP ${res.status}`;
        if (res.status !== 404) {
          break;
        }
      } catch (e) {
        this.problems.add(
          `schema ${name} for PL ${resolved.label} is not cached and could not be downloaded (offline?): ${e}`
        );
        return undefined;
      }
    }
    this.problems.add(`schema ${name} not found for PL ${resolved.label} (${lastStatus})`);
    return undefined;
  }

  private writeCache(dir: string, file: string, text: string, resolved: ResolvedVersion) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, text);
      if (resolved.ref === "master") {
        this.pruneStaleLatest(resolved.key);
      }
    } catch (e) {
      this.problems.add(`could not write schema cache ${dir}: ${e}`);
    }
  }

  private pruneStaleLatest(currentKey: string) {
    for (const entry of fs.readdirSync(this.options.cacheDir)) {
      if (entry.startsWith("master-") && entry !== currentKey) {
        fs.rmSync(path.join(this.options.cacheDir, entry), { recursive: true, force: true });
      }
    }
  }

  private get refsFile(): string {
    return path.join(this.options.cacheDir, "refs.json");
  }

  private readRefs(): Record<IsoDate, string> {
    try {
      return JSON.parse(fs.readFileSync(this.refsFile, "utf-8"));
    } catch {
      return {};
    }
  }

  private writeRefs(refs: Record<IsoDate, string>) {
    try {
      fs.mkdirSync(this.options.cacheDir, { recursive: true });
      fs.writeFileSync(this.refsFile, JSON.stringify(refs, undefined, 2) + "\n");
    } catch (e) {
      this.problems.add(`could not write ${this.refsFile}: ${e}`);
    }
  }
}
