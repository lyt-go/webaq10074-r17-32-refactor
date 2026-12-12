import { readMediaOrder } from './release-media-store.js';

const cabinet = '/station-media';

async function cabinetRequest(path, options) {
  const response = await fetch(cabinet + path, options);
  if (!response.ok) {
    throw new Error((await response.json().catch(() => null))?.message ?? '无法访问本站接班介质柜。');
  }
  return response;
}

export function fetchCabinetOrder(site) {
  return cabinetRequest('?' + new URLSearchParams({ site })).then(response => response.text());
}

export function fetchCabinetPublic(site, path) {
  return cabinetRequest('/public?' + new URLSearchParams({ site, path })).then(response => response.arrayBuffer());
}

function directoryFiles(order, sources) {
  const entries = [['release-manifest.json', sources.manifest],
    ...order.files.map(file => [file.path, sources.files.get(file.path)])];
  if (entries.some(([, bytes]) => !bytes)) throw new Error('柜内公开件不完整。');
  return entries.map(([path, bytes]) => {
    const file = new File([bytes], path.split('/').pop());
    Object.defineProperty(file, 'webkitRelativePath', { value: 'cabinet/' + path });
    return file;
  });
}

// 一次读取就取回柜内本次全部公开件：核交单和实际文件来自同一份快照，
// 不会在换柜期间读到一半旧件一半新件。
export async function fetchCabinetDirectory(site) {
  const response = await cabinetRequest('/take?' + new URLSearchParams({ site }));
  const { order: raw, files } = await response.json();
  const order = readMediaOrder(JSON.stringify(raw));
  const sources = { manifest: base64Bytes(files.find(file => file.path === 'release-manifest.json')?.base64),
    files: new Map(files.map(file => [file.path, base64Bytes(file.base64)])) };
  return { order, files: directoryFiles(order, sources) };
}

// 按构建编号从柜外公开件存档取回一份实际公开件，供换柜后找回与内部复查单相配的公开件。
export async function fetchArchivedDirectory(buildId) {
  const response = await cabinetRequest('/archive?' + new URLSearchParams({ buildId }));
  const { files } = await response.json();
  const decoded = new Map(files.map(file => [file.path, base64Bytes(file.base64)]));
  const manifest = decoded.get('release-manifest.json');
  const publicFiles = files.filter(file => file.path !== 'release-manifest.json').map(file => ({ path: file.path }));
  return directoryFiles({ files: publicFiles }, { manifest, files: decoded });
}

function base64Bytes(text) {
  if (typeof text !== 'string') throw new Error('柜内公开件不完整。');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function writeCabinetDirectory(files, order, signal, progress) {
  const response = await cabinetRequest('/writes', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(order) });
  const { id } = await response.json();
  const session = '/writes/' + encodeURIComponent(id);
  try {
    const manifest = files.find(file => file.webkitRelativePath.split('/').length === 2 &&
      file.name === 'release-manifest.json');
    const entries = [...files.filter(file => file !== manifest),
      manifest].filter(Boolean);
    for (const [index, file] of entries.entries()) {
      signal.throwIfAborted();
      const path = file.webkitRelativePath.split('/').slice(1).join('/');
      await cabinetRequest(session + '?' + new URLSearchParams({ path }), { method: 'PUT', body: file });
      progress(index + 1, entries.length);
    }
    signal.throwIfAborted();
    await cabinetRequest(session, { method: 'POST' });
  } catch (error) {
    await cabinetRequest(session, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
}
