import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { randomUUID, createHash } from "node:crypto";
import { RemoteError } from "../../protocol/src/index.ts";
import type { Config } from "./config.ts";
import { visibleWorkingDirectory } from "./deployment-scope.ts";
import type { Store } from "./store.ts";
export function homeDirectory(input: string, home: string) {
  const root = fs.realpathSync(home);
  const target = fs.realpathSync(path.resolve(input));
  const rel = path.relative(root, target);
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel) ||
    !fs.statSync(target).isDirectory()
  )
    throw new RemoteError("invalid_directory");
  fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK);
  return target;
}
export function browse(input: string, home: string) {
  const dir = homeDirectory(input, home);
  return {
    path: dir,
    parent: dir === fs.realpathSync(home) ? null : path.dirname(dir),
    directories: fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .flatMap((e) => {
        try {
          const target = homeDirectory(path.join(dir, e.name), home);
          return [{ name: e.name, path: target }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 1000),
  };
}
const dependencies = new Set(["node_modules", "vendor", "venv", "bower_components"]);
function logoPriority(file: string, repoImage: string) {
  const name = path.basename(file).toLowerCase();
  if (name === repoImage) return -1;
  if (name === "logo.png") return 0;
  if (name === "icon.png") return 1;
  return name.endsWith("logo.png") ? 2 : 3;
}
async function* projectIcons(root: string, config: Config) {
  const repoImage = path.basename(root).toLowerCase() + ".png";
  let directories = [root];
  let remaining = 512;
  let entries = 20000;
  let attempts = 16;
  while (directories.length && remaining && entries) {
    const next: string[] = [];
    const candidates: string[] = [];
    for (const dir of directories) {
      if (!remaining || !entries) break;
      remaining--;
      try {
        if (
          (await fs.promises.realpath(dir)) !== dir ||
          !visibleWorkingDirectory(config, dir)
        )
          continue;
        const handle = await fs.promises.opendir(dir);
        for await (const item of handle) {
          if (!entries) break;
          entries--;
          if (item.name.startsWith(".")) continue;
          if (
            item.isDirectory() &&
            next.length < remaining &&
            !dependencies.has(item.name.toLowerCase())
          )
            next.push(path.join(dir, item.name));
          if (
            item.isFile() &&
            (item.name.toLowerCase() === repoImage ||
              /(?:icon|logo)\.png$/i.test(item.name))
          )
            candidates.push(path.join(dir, item.name));
        }
      } catch {
        continue;
      }
    }
    candidates.sort(
      (a, b) =>
        logoPriority(a, repoImage) - logoPriority(b, repoImage) || a.localeCompare(b),
    );
    for (const file of candidates) {
      yield file;
      if (--attempts === 0) return;
    }
    directories = next;
  }
}
export async function projectLogo(cwd: string, config: Config) {
  const { home } = config;
  let root: string;
  try {
    root = homeDirectory(cwd, home);
    if (root === fs.realpathSync(home) || !fs.existsSync(path.join(root, ".git")))
      return null;
  } catch {
    return null;
  }
  for await (const file of projectIcons(root, config)) {
    try {
      if (!fs.existsSync(file) || fs.realpathSync(file) !== file) continue;
      const fd = fs.openSync(
        file,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      let bytes: Buffer;
      try {
        const stat = fs.fstatSync(fd);
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size > 1024 * 1024 ||
          stat.size < 8
        )
          continue;
        bytes = Buffer.alloc(stat.size);
        if (
          fs.readSync(fd, bytes) !== stat.size ||
          bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a"
        )
          continue;
      } finally {
        fs.closeSync(fd);
      }
      const icon = await sharp(bytes, { limitInputPixels: 4096 * 4096 })
        .resize(96, 96, { fit: "contain", background: "transparent" })
        .png()
        .toBuffer();
      return icon.toString("base64");
    } catch {
      continue;
    }
  }
  return null;
}
export async function uploadImage(
  bytes: Buffer,
  session: string,
  device: string,
  config: Config,
  store: Store,
) {
  if (bytes.length > config.uploadBytes) throw new RemoteError("image_too_large", 413);
  const used = Number(
    (
      store.db.prepare("SELECT COALESCE(SUM(size),0) AS bytes FROM uploads").get() as {
        bytes: number;
      }
    ).bytes,
  );
  if (used + bytes.length > config.uploadQuotaBytes)
    throw new RemoteError("upload_quota", 413);
  let data: Buffer;
  try {
    const image = sharp(bytes, { limitInputPixels: 40000000, animated: false });
    const metadata = await image.metadata();
    if (!["jpeg", "png", "webp", "heif"].includes(metadata.format ?? ""))
      throw new Error("format");
    data = await image.rotate().png().toBuffer();
  } catch {
    throw new RemoteError("unsupported_image");
  }
  if (data.length > config.uploadBytes || used + data.length > config.uploadQuotaBytes)
    throw new RemoteError("image_too_large", 413);
  const id = randomUUID();
  const file = path.join(config.dataDir, "attachments", `${id}.png`);
  fs.writeFileSync(file, data, { mode: 0o600, flag: "wx" });
  try {
    store.db
      .prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?,0)")
      .run(
        id,
        session,
        device,
        file,
        "image/png",
        createHash("sha256").update(data).digest("hex"),
        data.length,
        Date.now(),
      );
  } catch (e) {
    fs.rmSync(file);
    throw e;
  }
  return { id, mime: "image/png", size: data.length };
}
export function imageBlocks(
  ids: string[],
  session: string,
  device: string,
  store: Store,
) {
  return ids.map((id) => {
    const row = store.db
      .prepare("SELECT file,mime FROM uploads WHERE id=? AND session=? AND device=?")
      .get(id, session, device) as { file: string; mime: string } | undefined;
    if (!row) throw new RemoteError("invalid_attachment");
    return {
      type: "image" as const,
      data: fs.readFileSync(row.file).toString("base64"),
      mimeType: row.mime,
    };
  });
}
