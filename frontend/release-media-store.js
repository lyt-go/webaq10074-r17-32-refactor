import { confirmDelivery, createDelivery, readDelivery } from './handover-store.js';
import { readReceipts, readRecords } from './release-evidence.js';
import { readReleaseDirectory } from './release-package.js';

const STORAGE = 'release-verify-desk:media-intake';
const ORDER_TYPE = 'public-media-handover';
const DIGEST = /^[a-f0-9]{64}$/;
const UID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function readInventory(entries) {
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error('核交单缺少公开介质文件清单。');
  }
  const inventory = entries.map(entry => {
    const { path, bytes, sha256 } = entry ?? {};
    if (typeof path !== 'string' || !path || path === 'release-manifest.json' ||
        !Number.isSafeInteger(bytes) || bytes < 0 || typeof sha256 !== 'string' || !DIGEST.test(sha256)) {
      throw new Error('核交单的公开文件路径、大小或校验值不符。');
    }
    return { path, bytes, sha256 };
  });
  if (new Set(inventory.map(file => file.path)).size !== inventory.length) {
    throw new Error('核交单的公开文件路径重复。');
  }
  return inventory;
}

async function checksum(file) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function readPublicMedia(directory) {
  const paths = Array.from(directory, file => file.webkitRelativePath.split('/').slice(1).join('/'));
  if (new Set(paths).size !== paths.length) throw new Error('请选择完整的本次公开目录。');
  const { manifest } = await readReleaseDirectory(directory, 'public');
  const manifestFile = directory[paths.indexOf('release-manifest.json')];
  const { version, buildId, files: expected } = manifest;
  return { version, buildId, manifestDigest: await checksum(manifestFile), files: readInventory(expected) };
}

export function matchesMediaDirectory(order, media) {
  if (!order || !media || order.delivery.version !== media.version || order.delivery.buildId !== media.buildId ||
      order.manifestDigest !== media.manifestDigest || readReceipts()[media.version]?.buildId !== media.buildId) {
    return false;
  }
  if (order.formatVersion === 1) return true;
  const actualFiles = new Map(media.files.map(file => [file.path, file]));
  return order.files.length === actualFiles.size && order.files.every(expected => {
    const actual = actualFiles.get(expected.path);
    return actual?.bytes === expected.bytes && actual.sha256 === expected.sha256;
  });
}

export function issueMediaOrder(site, notice, media) {
  const order = { type: ORDER_TYPE, formatVersion: 2, id: crypto.randomUUID(), site: site.trim(),
    manifestDigest: media.manifestDigest, files: readInventory(media.files), delivery: createDelivery(notice, notice.markup) };
  if (!order.site || !matchesMediaDirectory(order, media)) throw new Error('请选用本机已签发的正式公开目录。');
  return order;
}

export function readMediaOrder(text) {
  const order = JSON.parse(text);
  if (order?.type !== ORDER_TYPE || ![1, 2].includes(order.formatVersion) || !UID.test(order.id)
      || typeof order.site !== 'string' || !order.site.trim() || !DIGEST.test(order.manifestDigest)) {
    throw new Error('请选择有效的公开介质核交单。');
  }
  const { type, formatVersion, id, site, manifestDigest, delivery } = order;
  const result = { type, formatVersion, id, site, manifestDigest, delivery: readDelivery(JSON.stringify(delivery)) };
  if (formatVersion === 2) result.files = readInventory(order.files);
  return result;
}

export function priorMediaIntake(id) {
  return readRecords(`${STORAGE}:${id}`);
}

export async function acceptMediaOrder(site, order, media, markup) {
  const accept = () => {
    if (site.trim() !== order.site || !matchesMediaDirectory(order, media) || !markup.trim()) {
      throw new Error('本站、已签公开目录或两者对应的核交单不符。');
    }
    const key = `${STORAGE}:${order.id}`;
    const prior = priorMediaIntake(order.id);
    if (prior.site === order.site && prior.manifestDigest === order.manifestDigest) return prior;
    if (prior.site) throw new Error('该核交单编号已有另一笔记录。');
    const record = confirmDelivery(order.site, order.delivery, markup);
    // 领取记录按核交单编号保留，换柜或再次接班后仍能按原号查回。
    const result = { site: record.site, version: record.version, buildId: record.buildId,
      manifestDigest: media.manifestDigest, receivedAt: record.receivedAt };
    localStorage.setItem(key, JSON.stringify(result));
    localStorage.setItem(`${STORAGE}:latest:${order.site}`, JSON.stringify(result));
    return result;
  };
  const lock = `${STORAGE}:${order.id}`;
  return navigator.locks ? navigator.locks.request(lock, accept) : accept();
}
