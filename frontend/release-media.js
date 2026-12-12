import { renderBulletin } from './bulletin.js';
import { readableNotices } from './notices.js';
import { readReceipts } from './release-evidence.js';
import { acceptMediaOrder, issueMediaOrder, matchesMediaDirectory, priorMediaIntake, readMediaOrder,
  readPublicMedia } from './release-media-store.js';
import { downloadJSON } from './json-download.js';
import { fetchCabinetDirectory, writeCabinetDirectory } from './release-media-cabinet.js';

const directory = document.querySelector('#media-directory');
const ownStatus = document.querySelector('#media-status');
const send = document.querySelector('#media-send');
const target = document.querySelector('#media-target');
const exportButton = document.querySelector('#media-export');
const sendResult = document.querySelector('#media-send-result');
const incoming = document.querySelector('#media-order');
const site = document.querySelector('#media-site');
const article = document.querySelector('#media-notice');
const inventory = document.querySelector('#media-inventory');
const inventorySummary = document.querySelector('#media-inventory-summary');
const inventoryFiles = document.querySelector('#media-inventory-files');
const matchStatus = document.querySelector('#media-match');
const receiveResult = document.querySelector('#media-receive-result');
const accept = document.querySelector('#media-accept');
const cabinetWrite = document.querySelector('#media-cabinet-write');
const cabinetWriteResult = document.querySelector('#media-cabinet-write-result');
const cabinetStop = document.querySelector('#media-cabinet-stop');
const cabinetRead = document.querySelector('#media-cabinet-read');
const cabinetReadResult = document.querySelector('#media-cabinet-read-result');

let media;
let order;
let busy = false;
let writing;
let reading = false;

function currentRelease() {
  return readableNotices().find(notice => notice.version === media?.version && notice.buildId === media.buildId);
}

function controls() {
  const matched = matchesMediaDirectory(order, media);
  exportButton.disabled = !currentRelease();
  cabinetWrite.disabled = Boolean(writing || !currentRelease() || !target.value.trim());
  cabinetStop.disabled = !writing || writing.signal.aborted;
  cabinetRead.disabled = reading || !site.value.trim();
  accept.disabled = busy || !matched || site.value.trim() !== order.site;
  if (!order) matchStatus.textContent = '';
  else if (!media) matchStatus.textContent = '请在本机选入已签发的实际公开目录。';
  else matchStatus.textContent = matched ? `实际公开介质与核交单一致，已核对 ${media.files.length} 个文件。`
    : '本机的已签公开目录与核交单不符。';
}

function showInventory(files = []) {
  inventory.open = false;
  inventory.hidden = files.length === 0;
  inventorySummary.textContent = `核交单文件清单（${files.length} 个文件）`;
  inventoryFiles.replaceChildren(...files.map(({ path, bytes }) => {
    const item = document.createElement('li');
    item.textContent = `${path} · ${bytes} 字节`;
    return item;
  }));
}

function showOrder(candidate) {
  order = candidate;
  renderBulletin(article, order.delivery.markup);
  showInventory(order.files);
  const prior = priorMediaIntake(order.id);
  receiveResult.textContent = prior.site === order.site && prior.manifestDigest === order.manifestDigest
    ? `${order.site} 已办理本次核交，领取时间 ${prior.receivedAt}。` : `${order.site} 待办理本次核交。`;
}

directory.addEventListener('change', async () => {
  const files = directory.files;
  const selected = files[0];
  media = undefined;
  ownStatus.textContent = '';
  controls();
  if (!selected) return;
  try {
    const candidate = await readPublicMedia(files);
    if (directory.files[0] !== selected) return;
    if (readReceipts()[candidate.version]?.buildId !== candidate.buildId) {
      throw new Error('请先在本机验收并签发这份公开目录。');
    }
    media = candidate;
    ownStatus.textContent = `${media.version} 本次公开介质已核对 ${media.files.length} 个文件。`;
  } catch (error) {
    if (directory.files[0] === selected) ownStatus.textContent = error.message;
  }
  controls();
});

send.addEventListener('submit', event => {
  event.preventDefault();
  try {
    const notice = currentRelease();
    if (!notice) throw new Error('本次公开介质尚没有正式简报。');
    const issued = issueMediaOrder(target.value, notice, media);
    downloadJSON(issued, `media-${issued.delivery.version}-${issued.id}.json`);
    sendResult.textContent = `已向 ${issued.site} 发出本次核交单。`;
  } catch (error) {
    sendResult.textContent = error.message;
  }
});

target.addEventListener('input', controls);
cabinetWrite.addEventListener('click', async () => {
  const notice = currentRelease();
  if (writing || !notice || !target.value.trim()) return;
  writing = new AbortController();
  cabinetWriteResult.textContent = '正在登记介质写入。';
  controls();
  try {
    const issued = issueMediaOrder(target.value, notice, media);
    const files = Array.from(directory.files);
    if (files.length !== issued.files.length + 1) throw new Error('请重新选择已核对的公开目录。');
    await writeCabinetDirectory(files, issued, writing.signal, (written, total) => {
      cabinetWriteResult.textContent = `柜内已写入 ${written}/${total} 个文件。`;
    });
    cabinetWriteResult.textContent = `已将 ${issued.delivery.version} 写入 ${issued.site} 介质柜。`;
  } catch (error) {
    cabinetWriteResult.textContent = writing.signal.aborted ? '已停止后续文件写入。' : error.message;
  } finally {
    writing = undefined;
    controls();
  }
});

cabinetStop.addEventListener('click', () => {
  writing?.abort();
  controls();
});

cabinetRead.addEventListener('click', async () => {
  const station = site.value.trim();
  if (reading || !station) return;
  reading = true;
  cabinetReadResult.textContent = '正在核对柜内实际文件。';
  media = undefined;
  order = undefined;
  renderBulletin(article, '');
  showInventory();
  receiveResult.textContent = '';
  directory.disabled = incoming.disabled = true;
  controls();
  try {
    const { order: candidate, files } = await fetchCabinetDirectory(station);
    const actual = await readPublicMedia(files);
    if (candidate.site !== station || !matchesMediaDirectory(candidate, actual)) {
      throw new Error('柜内实际介质、本站已签公开目录或核交单不符。');
    }
    if (station !== site.value.trim()) return;
    media = actual;
    showOrder(candidate);
    cabinetReadResult.textContent = `已读回 ${candidate.delivery.version} 的 ${actual.files.length} 个公开文件。`;
  } catch (error) {
    cabinetReadResult.textContent = error.message;
  } finally {
    reading = false;
    directory.disabled = incoming.disabled = false;
    controls();
  }
});

incoming.addEventListener('change', async () => {
  const file = incoming.files[0];
  order = undefined;
  renderBulletin(article, '');
  showInventory();
  receiveResult.textContent = '';
  controls();
  if (!file) return;
  try {
    const candidate = readMediaOrder(await file.text());
    if (incoming.files[0] !== file) return;
    showOrder(candidate);
  } catch (error) {
    if (incoming.files[0] === file) receiveResult.textContent = error.message;
  }
  controls();
});

site.addEventListener('input', controls);
accept.addEventListener('click', async () => {
  if (busy || !order) return;
  const selected = order;
  busy = true;
  controls();
  try {
    const record = await acceptMediaOrder(site.value, selected, media, article.innerHTML);
    if (order === selected) receiveResult.textContent = `${record.site} 已核交并领取，领取时间 ${record.receivedAt}。`;
  } catch (error) {
    if (order === selected) receiveResult.textContent = error.message;
  } finally {
    busy = false;
    controls();
  }
});

window.addEventListener('storage', controls);
