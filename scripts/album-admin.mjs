import http from "node:http";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import Busboy from "busboy";
import OSS from "ali-oss";
import sharp from "sharp";
import YAML from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "scripts/album-admin-ui");
const albumDir = path.join(root, "src/content/albums");
const port = Number(process.env.ALBUM_ADMIN_PORT || 4311);
const reviewState = new Map();

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function safeSegment(value, label = "slug") {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value || "")) {
    throw new Error(`${label} 只能包含小写字母、数字和连字符`);
  }
  return value;
}

function safeFileName(value, fallback) {
  const extension = path.extname(value).toLowerCase();
  const base = path.basename(value, extension)
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return `${base || fallback}${extension || ".jpg"}`;
}

async function loadProvinces() {
  const source = await readFile(path.join(root, "src/data/provinces.ts"), "utf8");
  return [...source.matchAll(/\{ adcode: (\d+), name: "([^"]+)", slug: "([^"]+)" \}/g)].map(
    match => ({ adcode: Number(match[1]), name: match[2], slug: match[3] })
  );
}

async function loadAlbums() {
  await mkdir(albumDir, { recursive: true });
  const files = (await readdir(albumDir)).filter(file => /\.ya?ml$/.test(file));
  return Promise.all(
    files.map(async file => ({
      id: file.replace(/\.ya?ml$/, ""),
      file,
      ...YAML.parse(await readFile(path.join(albumDir, file), "utf8")),
    }))
  );
}

async function parseBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function parseMultipart(req) {
  const tempDir = await mkdtemp(path.join(tmpdir(), "album-admin-"));
  const fields = {};
  const files = new Map();
  const writes = [];
  await new Promise((resolve, reject) => {
    const busboy = Busboy({ headers: req.headers, limits: { files: 200, fileSize: 100 * 1024 * 1024 } });
    busboy.on("field", (name, value) => {
      fields[name] = value;
    });
    busboy.on("file", (name, stream, info) => {
      const target = path.join(tempDir, `${randomUUID()}-${path.basename(info.filename)}`);
      const output = createWriteStream(target);
      writes.push(new Promise((done, fail) => {
        output.on("finish", done);
        output.on("error", fail);
      }));
      stream.pipe(output);
      files.set(name, { target, filename: info.filename, mimeType: info.mimeType });
    });
    busboy.on("error", reject);
    busboy.on("finish", resolve);
    req.pipe(busboy);
  });
  await Promise.all(writes);
  return { fields, files, tempDir };
}

async function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    let output = "";
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(output);
      else reject(new Error(output || `${command} 退出，状态码 ${code}`));
    });
  });
}

async function diffFingerprint() {
  const diff = await run("git", ["diff", "--binary", "HEAD"]);
  const untracked = await run("git", ["ls-files", "--others", "--exclude-standard"]);
  return createHash("sha256").update(diff).update(untracked).digest("hex");
}

async function saveAlbum(req) {
  const { fields, files, tempDir } = await parseMultipart(req);
  try {
    const input = JSON.parse(fields.album || "{}");
    const provinces = await loadProvinces();
    const province = provinces.find(item => item.adcode === Number(input.provinceAdcode));
    if (!province) throw new Error("请选择有效省份");
    const albumSlug = safeSegment(input.slug, "相册 slug");
    if (!String(input.title || "").trim()) throw new Error("请填写相册标题");
    if (!Array.isArray(input.photos) || input.photos.length === 0) throw new Error("请至少选择一张照片");

    const id = `${province.slug}-${albumSlug}`;
    const yamlPath = path.join(albumDir, `${id}.yaml`);
    const isEditing = Boolean(input.existingId);
    if (isEditing && input.existingId !== id) {
      throw new Error("编辑已有相册时不能更改省份或路径名称");
    }
    if (!isEditing) {
      try {
        await access(yamlPath);
        throw new Error(`相册 ${id} 已存在，请使用新的 slug`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    const galleryDir = path.join(root, "public/gallery", province.slug, albumSlug);
    const thumbDir = path.join(galleryDir, "thumbs");
    await mkdir(thumbDir, { recursive: true });
    const usedNames = new Set();
    const photos = [];

    for (let index = 0; index < input.photos.length; index += 1) {
      const original = files.get(`photo-${index}`);
      const thumbnail = files.get(`thumb-${index}`);
      const existing = input.photos[index];
      if (!original && !existing.existingSrc) throw new Error(`第 ${index + 1} 张照片缺少原图`);
      const sourceName = original?.filename || new URL(existing.existingSrc, "http://local").pathname;
      let fileName = safeFileName(path.basename(sourceName), `photo-${index + 1}`);
      if (usedNames.has(fileName)) fileName = `${index + 1}-${fileName}`;
      usedNames.add(fileName);
      const thumbName = `${path.basename(fileName, path.extname(fileName))}.webp`;
      let src = existing.existingSrc;
      let width = Number(existing.width);
      let height = Number(existing.height);
      if (original) {
        await copyFile(original.target, path.join(galleryDir, fileName));
        const metadata = await sharp(original.target).metadata();
        src = `/gallery/${province.slug}/${albumSlug}/${fileName}`;
        width = metadata.width;
        height = metadata.height;
      }
      let thumbnailUrl = existing.existingThumbnail || src;
      if (thumbnail) {
        await sharp(thumbnail.target).webp({ quality: 84 }).toFile(path.join(thumbDir, thumbName));
        thumbnailUrl = `/gallery/${province.slug}/${albumSlug}/thumbs/${thumbName}`;
      }
      if (!width || !height) throw new Error(`无法读取第 ${index + 1} 张照片尺寸`);
      photos.push({
        src,
        thumbnail: thumbnailUrl,
        width,
        height,
        alt: existing.alt || `${input.title}照片 ${index + 1}`,
        ...(existing.caption ? { caption: existing.caption } : {}),
        ...(existing.takenAt ? { takenAt: existing.takenAt } : {}),
        ...(existing.location ? { location: existing.location } : {}),
      });
    }

    const coverIndex = Math.max(0, Math.min(Number(input.coverIndex) || 0, photos.length - 1));
    const album = {
      title: input.title.trim(),
      slug: albumSlug,
      province,
      description: input.description?.trim() || `${input.title.trim()}旅行影像。`,
      cover: photos[coverIndex].thumbnail,
      takenAt: input.takenAt || new Date().toISOString().slice(0, 10),
      photos,
    };
    await writeFile(yamlPath, YAML.stringify(album, { lineWidth: 0 }), "utf8");
    return { id, album, message: "相册已保存到本地，可在站点中预览" };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function serveAlbumPhoto(res, id, index, kind) {
  safeSegment(id, "相册 ID");
  if (!Number.isInteger(index) || index < 0 || !["src", "thumbnail"].includes(kind)) {
    throw new Error("无效的照片请求");
  }
  const album = YAML.parse(await readFile(path.join(albumDir, `${id}.yaml`), "utf8"));
  const source = album.photos[index]?.[kind] || album.photos[index]?.src;
  if (!source) throw new Error("照片不存在");
  if (source.startsWith("/gallery/")) {
    const target = path.resolve(root, "public", source.slice(1));
    const galleryRoot = path.resolve(root, "public/gallery");
    if (!target.startsWith(`${galleryRoot}${path.sep}`)) throw new Error("无效的图片路径");
    res.writeHead(200, { "content-type": mimeTypes[path.extname(target)] || "application/octet-stream" });
    return createReadStream(target).pipe(res);
  }
  const remote = new URL(source);
  if (remote.protocol !== "https:") throw new Error("只允许读取 HTTPS 图片");
  const response = await fetch(remote);
  if (!response.ok) throw new Error(`读取原图失败：${response.status}`);
  res.writeHead(200, { "content-type": response.headers.get("content-type") || "application/octet-stream" });
  res.end(Buffer.from(await response.arrayBuffer()));
}

function ossConfig() {
  const required = ["OSS_REGION", "OSS_BUCKET", "OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET", "OSS_CDN_BASE_URL"];
  const missing = required.filter(name => !process.env[name]);
  if (missing.length) throw new Error(`缺少 OSS 环境变量：${missing.join(", ")}`);
  return {
    client: new OSS({
      region: process.env.OSS_REGION,
      bucket: process.env.OSS_BUCKET,
      accessKeyId: process.env.OSS_ACCESS_KEY_ID,
      accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET,
    }),
    baseUrl: process.env.OSS_CDN_BASE_URL.replace(/\/$/, ""),
    prefix: (process.env.OSS_PREFIX || "").replace(/^\/+|\/+$/g, ""),
  };
}

async function uploadAlbum(id) {
  safeSegment(id, "相册 ID");
  const yamlPath = path.join(albumDir, `${id}.yaml`);
  const album = YAML.parse(await readFile(yamlPath, "utf8"));
  const localPrefix = `/gallery/${album.province.slug}/${album.slug}/`;
  if (!album.photos.some(photo => [photo.src, photo.thumbnail].some(value => value?.startsWith(localPrefix)))) {
    return { message: "这个相册已经使用 OSS 地址，无需重复上传" };
  }
  const galleryDir = path.join(root, "public", localPrefix);
  const { client, baseUrl, prefix } = ossConfig();
  const toRemote = localUrl => {
    const relative = localUrl.replace(/^\/gallery\//, "");
    const key = [prefix, relative].filter(Boolean).join("/");
    return { key, url: `${baseUrl}/${key}` };
  };
  for (const photo of album.photos) {
    for (const field of ["src", "thumbnail"]) {
      if (!photo[field]?.startsWith(localPrefix)) continue;
      const remote = toRemote(photo[field]);
      await client.put(remote.key, path.join(root, "public", photo[field]));
      photo[field] = remote.url;
    }
  }
  const cover = album.cover;
  album.cover = album.photos.find(photo => photo.thumbnail === cover)?.thumbnail ||
    (cover.startsWith(localPrefix) ? toRemote(cover).url : cover);
  await writeFile(yamlPath, YAML.stringify(album, { lineWidth: 0 }), "utf8");
  await rm(galleryDir, { recursive: true, force: true });
  reviewState.delete(id);
  return { message: "图片已上传 OSS，本地 YAML 已切换为 CDN 地址" };
}

async function reviewAlbum(id) {
  safeSegment(id, "相册 ID");
  const buildOutput = await run("npm", ["run", "build"]);
  const reviewOutput = await run("codex", [
    "review",
    "--uncommitted",
    "重点检查相册数据、图片路径、隐私泄露、构建兼容性和发布风险。只报告真实可操作的问题。",
  ]);
  const fingerprint = await diffFingerprint();
  const token = randomUUID();
  reviewState.set(id, { token, fingerprint });
  return { token, buildOutput, reviewOutput };
}

async function publishAlbum(id, token, message) {
  safeSegment(id, "相册 ID");
  const state = reviewState.get(id);
  if (!state || state.token !== token) throw new Error("请先完成当前改动的 AI review");
  if (state.fingerprint !== (await diffFingerprint())) throw new Error("review 后文件发生了变化，请重新检查");
  await run("git", ["add", "src/content/albums", "public/gallery", "scripts", "package.json", "package-lock.json", ".gitignore", "ALBUMS.md"]);
  await run("git", ["commit", "-m", message || `feat: add ${id} photo album`]);
  const branch = (await run("git", ["branch", "--show-current"])).trim();
  const output = await run("git", ["push", "origin", branch]);
  reviewState.delete(id);
  return { message: `已推送 ${branch}，GitHub Pages 将自动部署`, output };
}

async function serveStatic(req, res) {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const target = path.resolve(publicDir, relative);
  if (!target.startsWith(`${publicDir}${path.sep}`)) return json(res, 404, { error: "Not found" });
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error("Not found");
    res.writeHead(200, { "content-type": mimeTypes[path.extname(target)] || "application/octet-stream" });
    createReadStream(target).pipe(res);
  } catch {
    json(res, 404, { error: "Not found" });
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("content-security-policy", "default-src 'self'; img-src 'self' blob: data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'");
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/api/state") {
      return json(res, 200, {
        provinces: await loadProvinces(),
        albums: await loadAlbums(),
        ossConfigured: Boolean(process.env.OSS_REGION && process.env.OSS_BUCKET && process.env.OSS_CDN_BASE_URL),
      });
    }
    const photoMatch = url.pathname.match(/^\/api\/albums\/([^/]+)\/photos\/(\d+)\/(src|thumbnail)$/);
    if (req.method === "GET" && photoMatch) {
      return serveAlbumPhoto(res, photoMatch[1], Number(photoMatch[2]), photoMatch[3]);
    }
    if (req.method === "POST" && url.pathname === "/api/albums") return json(res, 201, await saveAlbum(req));
    if (req.method === "POST" && /^\/api\/albums\/[^/]+\/upload$/.test(url.pathname)) {
      return json(res, 200, await uploadAlbum(url.pathname.split("/")[3]));
    }
    if (req.method === "POST" && /^\/api\/albums\/[^/]+\/review$/.test(url.pathname)) {
      return json(res, 200, await reviewAlbum(url.pathname.split("/")[3]));
    }
    if (req.method === "POST" && /^\/api\/albums\/[^/]+\/publish$/.test(url.pathname)) {
      const body = await parseBody(req);
      return json(res, 200, await publishAlbum(url.pathname.split("/")[3], body.token, body.message));
    }
    return serveStatic(req, res);
  } catch (error) {
    process.stderr.write(`${error.stack || error}\n`);
    json(res, 400, { error: error.message || "操作失败" });
  }
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`相册管理端：http://127.0.0.1:${port}\n`);
});
