import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readMediaOrder } from '../release-media-store.js';

const route = '/station-media';
const manifestName = 'release-manifest.json';
// 接班柜只存一份完整的本次公开介质；公开件存档另放柜外，便于按构建找回。
const maximumSiteBytes = 5 * 1024 * 1024;
const maximumFileBytes = 32 * 1024 * 1024;
const maximumFiles = 2048;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const safeName = /^[a-zA-Z0-9_.!@$()+,-]+$/;
const buildIdPattern = /^[a-f0-9]{64}$/;

function reply(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

function checkedPath(path) {
  const parts = typeof path === 'string' ? path.split('/') : [];
  if (!parts.length || parts.some(part => !safeName.test(part) || part === '.' || part === '..') || /\.map$/i.test(path)) {
    throw new Error('接班介质柜不接收这项公开文件。');
  }
  return path;
}

function pathBytes(path) {
  return path.split('/');
}

async function body(request, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new Error('本次写入超过介质柜单文件上限。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function replaceFile(location, bytes) {
  const temporary = location + '.' + randomUUID() + '.pending';
  await mkdir(dirname(location), { recursive: true });
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, location);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readOptionalFile(location) {
  try {
    return await readFile(location);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function directoryFiles(directory, names) {
  const files = new Map();
  for (const name of names) {
    files.set(name, await readFile(join(directory, ...pathBytes(name))));
  }
  return files;
}

function orderBytes(order) {
  return order.files.reduce((total, file) => total + file.bytes, 0);
}

function bundle(files) {
  return [...files.entries()].map(([path, bytes]) => ({ path, base64: bytes.toString('base64') }));
}

export function createMediaCabinet(root, options = {}) {
  const sessions = new Map();
  const siteSessions = new Map();
  const siteStates = new Map();
  const archiveRoot = options.archiveRoot
    ?? process.env.STATION_MEDIA_ARCHIVE
    ?? join(dirname(root), basename(root) + '-release-archive');
  const siteDirectory = site => join(root, hash(site));
  const recordFile = site => join(siteDirectory(site), 'intake.json');

  async function loadSite(site) {
    const bytes = await readOptionalFile(recordFile(site));
    if (!bytes) return { order: undefined, files: new Map(), generation: undefined, directory: undefined };
    const text = bytes.toString('utf8');
    const raw = JSON.parse(text);
    const generation = typeof raw.generation === 'string' ? raw.generation : undefined;
    const order = readMediaOrder(text);
    const directory = generation
      ? join(siteDirectory(site), 'generations', generation)
      : join(siteDirectory(site), 'public');
    const files = await directoryFiles(directory, [manifestName, ...order.files.map(file => file.path)]);
    return { order, files, generation, directory };
  }

  function siteState(site) {
    let pending = siteStates.get(site);
    if (!pending) {
      pending = loadSite(site);
      siteStates.set(site, pending);
      pending.catch(() => siteStates.delete(site));
    }
    return pending;
  }

  async function archivePublic(order, files) {
    const buildId = order?.delivery?.buildId;
    if (!buildIdPattern.test(buildId ?? '')) throw new Error('本次公开介质缺少构建编号。');
    const manifest = JSON.parse((files.get(manifestName) ?? Buffer.from('{}')).toString('utf8'));
    if (manifest.buildId !== buildId || manifest.version !== order.delivery.version) {
      throw new Error('本次公开介质与清单构建不符。');
    }
    const target = join(archiveRoot, buildId);
    const publicDirectory = join(target, 'public');
    await rm(target, { recursive: true, force: true });
    try {
      for (const [path, bytes] of files) {
        const location = join(publicDirectory, ...pathBytes(path));
        await mkdir(dirname(location), { recursive: true });
        await writeFile(location, bytes);
      }
      await writeFile(join(target, 'order.json'), JSON.stringify(order, null, 2));
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async function writeDirectory(directory, files) {
    await mkdir(directory, { recursive: true });
    for (const [path, bytes] of files) {
      const location = join(directory, ...pathBytes(path));
      await mkdir(dirname(location), { recursive: true });
      await writeFile(location, bytes);
    }
  }

  async function commit(site, previous, order, files) {
    const generation = randomUUID();
    const directory = join(siteDirectory(site), 'generations', generation);
    const text = JSON.stringify({ ...order, generation });
    // 柜内只保留一份公开介质。所有新文件已在内存里备齐，先移走旧份再落盘，
    // 这样 5 MiB 的柜不会因为新旧两份同时存在而超限；读写方仍从内存快照取整份。
    if (previous.directory) await rm(previous.directory, { recursive: true, force: true });
    try {
      await writeDirectory(directory, files);
      await replaceFile(recordFile(site), text);
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      if (previous.directory && previous.files.size) await writeDirectory(previous.directory, previous.files).catch(() => {});
      throw error;
    }
    const state = { order, files, generation, directory };
    siteStates.set(site, Promise.resolve(state));
    await archivePublic(order, files).catch(() => {});
    return state;
  }

  async function archivedBundle(buildId) {
    const stored = join(archiveRoot, buildId, 'public');
    const manifestBytes = await readOptionalFile(join(stored, manifestName));
    if (manifestBytes) {
      const manifest = JSON.parse(manifestBytes.toString('utf8'));
      if (manifest.buildId === buildId) {
        const files = await directoryFiles(stored, [manifestName, ...manifest.files.map(file => file.path)]);
        return { version: manifest.version, buildId, files: bundle(files) };
      }
    }
    for (const base of archiveBases()) {
      let entries;
      try {
        entries = await readdir(base, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        for (const candidate of [join(base, entry.name, 'public'), join(base, entry.name)]) {
          const bytes = await readOptionalFile(join(candidate, manifestName));
          if (!bytes) continue;
          let manifest;
          try {
            manifest = JSON.parse(bytes.toString('utf8'));
          } catch {
            continue;
          }
          if (manifest.buildId !== buildId) continue;
          const names = [manifestName, ...manifest.files.map(file => file.path)];
          if (names.some(path => /\.map$/i.test(path))) continue;
          try {
            const files = await directoryFiles(candidate, names);
            return { version: manifest.version, buildId, files: bundle(files) };
          } catch {
            continue;
          }
        }
      }
    }
    return undefined;
  }

  function archiveBases() {
    const bases = new Set();
    for (const value of (process.env.STATION_RELEASE_ARCHIVE ?? '').split(process.platform === 'win32' ? ';' : ':')) {
      if (value) bases.add(value);
    }
    // 发布脚本把构建放在 <归档根>/<版本>/public。部署根通常就是其中一版。
    const releaseRoot = basename(root) === 'public' ? dirname(dirname(root)) : dirname(root);
    bases.add(releaseRoot);
    return bases;
  }

  return async (request, response, url) => {
    if (url.pathname !== route && !url.pathname.startsWith(route + '/')) return false;
    const { method } = request;
    const site = url.searchParams.get('site')?.trim();
    try {
      if (url.pathname === route + '/archive' && method === 'GET') {
        const buildId = url.searchParams.get('buildId')?.trim();
        if (!buildIdPattern.test(buildId ?? '')) throw new Error('请按公开构建编号找回公开件。');
        const found = await archivedBundle(buildId);
        if (!found) reply(response, 404, { message: '公开件存档中没有这次构建。' });
        else reply(response, 200, found);
      } else if (url.pathname === route && method === 'GET' && site) {
        const state = await siteState(site);
        if (!state.order) reply(response, 404, { message: '柜内尚无可核对的公开介质。' });
        else reply(response, 200, state.order);
      } else if (url.pathname === route + '/take' && method === 'GET' && site) {
        const state = await siteState(site);
        if (!state.order) {
          reply(response, 404, { message: '柜内尚无可核对的公开介质。' });
        } else {
          const names = [manifestName, ...state.order.files.map(file => file.path)];
          const files = new Map(names.map(name => [name, state.files.get(name)]));
          if ([...files.values()].some(bytes => !bytes)) throw new Error('柜内公开介质不完整。');
          reply(response, 200, { order: state.order, files: bundle(files) });
        }
      } else if (url.pathname === route + '/public' && method === 'GET' && site) {
        const state = await siteState(site);
        if (!state.order) throw Object.assign(new Error('柜内尚无可核对的公开介质。'), { code: 'ENOENT' });
        const filename = checkedPath(url.searchParams.get('path'));
        if (filename !== manifestName && !state.order.files.some(file => file.path === filename)) {
          reply(response, 404, { message: '现行核交单没有该文件。' });
        } else {
          const bytes = state.files.get(filename);
          if (!bytes) throw new Error('柜内公开介质不完整。');
          response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
            'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
          response.end(bytes);
        }
      } else if (url.pathname === route + '/writes' && method === 'POST') {
        const order = readMediaOrder((await body(request, 1024 * 1024)).toString('utf8'));
        if (order.formatVersion !== 2 || order.site.length > 80 || order.files.length > maximumFiles) {
          throw new Error('请选择含完整公开清单和站点的核交单。');
        }
        if (orderBytes(order) > maximumSiteBytes) {
          throw new Error('本次公开介质超过介质柜的 5 MiB 上限。');
        }
        // 新的一次完整写入接管本站尚未送齐的旧会话；旧会话即使还在上传，
        // 也只能写进它自己的待写区，不再影响柜内现行公开件。
        const active = siteSessions.get(order.site);
        if (active) {
          const session = sessions.get(active);
          if (session) session.cancelled = true;
          sessions.delete(active);
          siteSessions.delete(order.site);
        }
        const pending = new Map();
        for (const file of order.files) pending.set(checkedPath(file.path), { sha256: file.sha256, bytes: file.bytes });
        pending.set(manifestName, { sha256: order.manifestDigest });
        const session = { order, pending, received: new Map(), writing: false, cancelled: false };
        sessions.set(order.id, session);
        siteSessions.set(order.site, order.id);
        reply(response, 201, { id: order.id, total: pending.size });
      } else {
        const writing = /^\/station-media\/writes\/([0-9a-f-]+)$/.exec(url.pathname);
        const session = writing && sessions.get(writing[1]);
        if (!session) {
          reply(response, 404, { message: '找不到介质写入。' });
        } else if (method === 'DELETE') {
          session.cancelled = true;
          sessions.delete(session.order.id);
          if (siteSessions.get(session.order.site) === session.order.id) siteSessions.delete(session.order.site);
          reply(response, 200, { id: session.order.id });
        } else if (method === 'PUT' && !session.writing && !session.cancelled) {
          const filename = checkedPath(url.searchParams.get('path'));
          const expected = session.pending.get(filename);
          if (!expected) throw new Error('本次核交单没有该待写文件。');
          session.writing = true;
          try {
            const bytes = await body(request, maximumFileBytes);
            if (hash(bytes) !== expected.sha256 || (expected.bytes !== undefined && bytes.length !== expected.bytes)) {
              throw new Error('实际写入文件与核交单不符。');
            }
            if (session.cancelled || sessions.get(session.order.id) !== session) {
              throw new Error('本次写入已经停止。');
            }
            session.received.set(filename, bytes);
            session.pending.delete(filename);
            reply(response, 200, { remaining: session.pending.size });
          } finally {
            session.writing = false;
          }
        } else if (method === 'POST' && !session.pending.size && !session.writing && !session.cancelled) {
          const names = [manifestName, ...session.order.files.map(file => file.path)];
          const files = new Map(names.map(name => [name, session.received.get(name)]));
          if (names.some(name => !files.get(name)) || session.received.size !== names.length) {
            reply(response, 409, { message: '柜内本次公开介质尚未写完。' });
            return true;
          }
          const total = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0);
          const state = await siteState(session.order.site);
          const recordBytes = Buffer.byteLength(JSON.stringify(session.order));
          if (total + recordBytes > maximumSiteBytes) {
            throw new Error('本次公开介质超过介质柜的 5 MiB 上限。');
          }
          const committed = await commit(session.order.site, state, session.order, files);
          sessions.delete(session.order.id);
          if (siteSessions.get(session.order.site) === session.order.id) siteSessions.delete(session.order.site);
          reply(response, 200, { id: committed.order.id });
        } else {
          reply(response, 409, { message: '柜内本次公开介质尚未写完。' });
        }
      }
    } catch (error) {
      reply(response, error.code === 'ENOENT' ? 404 : 400, {
        message: error.code === 'ENOENT' ? '柜内尚无可核对的公开介质。'
          : error.code ? '本次柜内文件写入或读取失败。' : error.message,
      });
    }
    return true;
  };
}
