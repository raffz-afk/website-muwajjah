/**
 * SISTEM ABSENSI WAJAH MUSYRIF — Backend v5
 *
 * Endpoint:
 *  GET  ?mode=labels                              -> daftar musyrif
 *  GET  ?mode=images&id=XX                        -> base64 foto wajah utk face-api
 *  GET  ?mode=descriptors                         -> bundle descriptor wajah siap pakai
 *  GET  ?mode=recap&range=today|week|all          -> rekap log absensi
 *  GET  ?mode=settings                            -> baca pengaturan (jam, IP whitelist)
 *  GET  ?mode=admin_list_photos&id=XX
 *         &adminPassword=...                      -> daftar foto (admin)
 *  POST { id, nama, kelas, status }               -> catat absensi
 *  POST { action:'admin_login', adminPassword }   -> verifikasi admin
 *  POST { action:'admin_save_settings',
 *         adminPassword, settings:{...} }         -> simpan pengaturan
 *  POST { action:'admin_upload_photo',
 *         adminPassword, id, filename, dataUrl }  -> upload foto
 *  POST { action:'admin_delete_photo',
 *         adminPassword, fileId }                 -> hapus foto
 *  POST { action:'admin_upsert_descriptors',
 *         adminPassword, id|items }               -> simpan cache descriptor wajah
 *
 * CARA UPDATE:
 *  1. Buka project Apps Script lama -> ganti Code.gs dengan file ini
 *  2. Deploy -> Manage deployments -> Edit (pensil)
 *     -> Version: New version -> Deploy. URL tetap, tidak perlu ubah GAS_URL.
 *  3. Jika belum, jalankan setupTrigger() sekali.
 */

// ====================== KONFIG ======================
const SPREADSHEET_ID   = '1r505xvLCteR4CdC-ci2YyyCBSzMd-vb7Y63WSZETvoM';
const MASTER_FOLDER_ID = '1LOXjczP1It_4eIXrMMxtAutaEJSo-QJL';
const TZ               = 'Asia/Jakarta';
const ADMIN_PASSWORD   = 'bismillah';   // kata sandi admin
const SETTINGS_SHEET   = 'Settings';
// ====================================================

/* ===================== doGet ===================== */
function doGet(e) {
  try {
    const mode = (e && e.parameter && e.parameter.mode) || 'labels';

    if (mode === 'labels')   return _modeLabels();
    if (mode === 'images')   return _modeImages(e);
    if (mode === 'recap')    return _modeRecap(e);
    if (mode === 'settings') return _modeSettings();
    if (mode === 'descriptors') return _modeDescriptors(e);
    if (mode === 'admin_list_photos') return _modeAdminListPhotos(e);

    return _json({ ok:false, error:'unknown mode' });
  } catch (err) {
    return _json({ ok:false, error:String(err) });
  }
}

/* ===================== doPost ===================== */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    const action = String(body.action || '').trim();

    if (action === 'admin_login')         return _adminLogin(body);
    if (action === 'admin_save_settings') return _adminSaveSettings(body);
    if (action === 'admin_upload_photo')  return _adminUploadPhoto(body);
    if (action === 'admin_delete_photo')  return _adminDeletePhoto(body);
    if (action === 'admin_upsert_descriptors') return _adminUpsertDescriptors(body);

    // default: absensi (tidak ada action)
    return _logAbsensi(body);
  } catch (err) {
    return _json({ ok:false, error:String(err) });
  }
}

/* ===================== labels ===================== */
function _modeLabels(){
  const sh = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName('Data_Musyrif');
  const values = sh.getDataRange().getValues();
  const rows = values.slice(1).filter(r => r[0]).map(r => ({
    id:    String(r[0]).trim(),
    nama:  String(r[1] || '').trim(),
    kelas: String(r[2] || '').trim()
  }));
  return _json({ ok:true, data: rows });
}

/* ===================== images (face-api) ===================== */
function _modeImages(e){
  const id = String((e.parameter.id || '')).trim();
  if (!id) return _json({ ok:false, error:'id required' });
  const master = DriveApp.getFolderById(MASTER_FOLDER_ID);
  const sub = _findSubFolder(master, id);
  if (!sub) return _json({ ok:false, error:'subfolder ' + id + ' tidak ditemukan' });
  const images = [];
  const it = sub.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    const mt = f.getMimeType();
    if (mt && mt.indexOf('image/') === 0) {
      const b64 = Utilities.base64Encode(f.getBlob().getBytes());
      images.push('data:' + mt + ';base64,' + b64);
    }
  }
  return _json({ ok:true, id:id, images: images });
}


/* ===================== descriptors cache ===================== */
function _modeDescriptors(e){
  const id = String((e.parameter.id || '')).trim();
  if (id){
    const item = _readDescriptorCache(id);
    return _json({ ok:true, data: item ? [item] : [] });
  }
  return _json({ ok:true, data: _readAllDescriptorCache() });
}

function _getDescriptorCacheFolder(){
  const master = DriveApp.getFolderById(MASTER_FOLDER_ID);
  const it = master.getFoldersByName('_face_descriptor_cache');
  if (it.hasNext()) return it.next();
  return master.createFolder('_face_descriptor_cache');
}

function _descriptorFileName(id){
  return String(id).trim() + '.json';
}

function _readDescriptorCache(id){
  const folder = _getDescriptorCacheFolder();
  const name = _descriptorFileName(id);
  const it = folder.getFilesByName(name);
  if (!it.hasNext()) return null;
  try {
    const txt = it.next().getBlob().getDataAsString();
    const parsed = JSON.parse(txt || '{}');
    if (!parsed || !Array.isArray(parsed.descs)) return null;
    return {
      id: String(parsed.id || id),
      descs: parsed.descs,
      ts: Number(parsed.ts || Date.now())
    };
  } catch(err){
    return null;
  }
}

function _readAllDescriptorCache(){
  const folder = _getDescriptorCacheFolder();
  const out = [];
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    if (!/\.json$/i.test(f.getName())) continue;
    try {
      const parsed = JSON.parse(f.getBlob().getDataAsString() || '{}');
      if (parsed && parsed.id && Array.isArray(parsed.descs)) {
        out.push({
          id: String(parsed.id),
          descs: parsed.descs,
          ts: Number(parsed.ts || Date.now())
        });
      }
    } catch(err) {}
  }
  return out;
}

function _sanitizeDescriptorList(descsRaw){
  if (!Array.isArray(descsRaw)) return [];
  const clean = [];
  descsRaw.forEach(item => {
    if (!Array.isArray(item) || !item.length) return;
    const row = [];
    let valid = true;
    item.forEach(v => {
      const n = Number(v);
      if (!isFinite(n)) valid = false;
      row.push(n);
    });
    if (valid && row.length) clean.push(row);
  });
  return clean;
}

function _writeDescriptorCache(id, descs){
  const clean = _sanitizeDescriptorList(descs);
  const folder = _getDescriptorCacheFolder();
  const name = _descriptorFileName(id);
  const payload = JSON.stringify({
    id: String(id).trim(),
    descs: clean,
    ts: Date.now()
  });
  const it = folder.getFilesByName(name);
  if (it.hasNext()) {
    const file = it.next();
    file.setContent(payload);
    while (it.hasNext()) it.next().setTrashed(true);
    return;
  }
  folder.createFile(name, payload, MimeType.PLAIN_TEXT);
}

function _deleteDescriptorCache(id){
  if (!id) return;
  const folder = _getDescriptorCacheFolder();
  const it = folder.getFilesByName(_descriptorFileName(id));
  while (it.hasNext()) it.next().setTrashed(true);
}

function _adminUpsertDescriptors(body){
  if (!_checkAdmin(body)) return _json({ ok:false, error:'Tidak diizinkan' });
  const items = Array.isArray(body.items)
    ? body.items
    : [{ id: body.id, descs: body.descs }];
  let saved = 0;
  let deleted = 0;
  items.forEach(item => {
    const id = String((item && item.id) || '').trim();
    if (!id) return;
    const clean = _sanitizeDescriptorList(item.descs);
    if (clean.length) {
      _writeDescriptorCache(id, clean);
      saved++;
    } else {
      _deleteDescriptorCache(id);
      deleted++;
    }
  });
  return _json({ ok:true, saved: saved, deleted: deleted });
}

/* ===================== recap ===================== */
function _modeRecap(e){
  const range = String((e.parameter.range || 'today')).toLowerCase();
  const sh = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName('Log_Absensi');
  if (!sh) return _json({ ok:true, data: [] });
  const data = sh.getDataRange().getValues();
  const now = new Date();
  const todayStr   = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
  const weekAgoStr = Utilities.formatDate(new Date(now.getTime() - 7*86400000), TZ, 'yyyy-MM-dd');

  const out = [];
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!row[0] && !row[2]) continue;
    let tgl = '';
    try {
      const d = (row[0] instanceof Date) ? row[0] : new Date(row[0]);
      tgl = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    } catch(_) { tgl = String(row[0] || ''); }
    const obj = {
      tanggal: tgl,
      jam:    String(row[1] || ''),
      nama:   String(row[2] || ''),
      kelas:  String(row[3] || ''),
      status: String(row[4] || '')
    };
    if (range === 'today' && obj.tanggal !== todayStr) continue;
    if (range === 'week'  && obj.tanggal < weekAgoStr) continue;
    out.push(obj);
  }
  return _json({ ok:true, range: range, data: out });
}

/* ===================== settings ===================== */
function _modeSettings(){
  const data = _getSettings();
  return _json({ ok:true, data: data });
}

function _getSettings(){
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sh = ss.getSheetByName(SETTINGS_SHEET);
  if (!sh){
    sh = ss.insertSheet(SETTINGS_SHEET);
    sh.appendRow(['key','value']);
    sh.appendRow(['absen_start', '17:00']);
    sh.appendRow(['absen_end',   '17:30']);
    sh.appendRow(['lan_prefix_whitelist', '']);
  }
  const values = sh.getDataRange().getValues();
  const dict = {};
  for (let i = 1; i < values.length; i++){
    const k = String(values[i][0] || '').trim();
    const v = String(values[i][1] || '').trim();
    if (k) dict[k] = v;
  }
  return {
    absen_start: dict.absen_start || '17:00',
    absen_end:   dict.absen_end   || '17:30',
    lan_prefix_whitelist: dict.lan_prefix_whitelist
      ? dict.lan_prefix_whitelist.split(/[\s,]+/).map(s=>s.trim()).filter(Boolean)
      : []
  };
}

function _saveSettings(s){
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sh = ss.getSheetByName(SETTINGS_SHEET);
  if (!sh){
    sh = ss.insertSheet(SETTINGS_SHEET);
    sh.appendRow(['key','value']);
  }
  const wantValues = {
    absen_start: String(s.absen_start || '17:00'),
    absen_end:   String(s.absen_end   || '17:30'),
    lan_prefix_whitelist: Array.isArray(s.lan_prefix_whitelist)
      ? s.lan_prefix_whitelist.join(', ')
      : String(s.lan_prefix_whitelist || '')
  };
  // upsert
  const values = sh.getDataRange().getValues();
  const keyRow = {};
  for (let i = 1; i < values.length; i++){
    const k = String(values[i][0] || '').trim();
    if (k) keyRow[k] = i + 1; // 1-based row index
  }
  Object.keys(wantValues).forEach(k => {
    if (keyRow[k]){
      sh.getRange(keyRow[k], 2).setValue(wantValues[k]);
    } else {
      sh.appendRow([k, wantValues[k]]);
    }
  });
}

/* ===================== absensi (POST default) ===================== */
function _logAbsensi(body){
  const id    = String(body.id || '').trim();
  const nama  = String(body.nama || '').trim();
  const kelas = String(body.kelas || '').trim();
  const status = String(body.status || 'Hadir').trim();

  if (!id || !nama) return _json({ ok:false, error:'id/nama kosong' });

  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sh = ss.getSheetByName('Log_Absensi');
  const now = new Date();
  const tgl = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');

  const data = sh.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    const rowTgl = Utilities.formatDate(new Date(data[i][0]), TZ, 'yyyy-MM-dd');
    if (rowTgl === tgl && String(data[i][2]).trim() === nama) {
      return _json({ ok:false, error:'sudah absen hari ini', duplicate:true });
    }
  }
  sh.appendRow([
    now,
    Utilities.formatDate(now, TZ, 'HH:mm:ss'),
    nama, kelas, status
  ]);
  return _json({ ok:true, message:'Absensi tercatat: ' + nama + ' (' + status + ')' });
}

/* ===================== ADMIN ===================== */
function _checkAdmin(body){
  return String(body.adminPassword || '') === ADMIN_PASSWORD;
}

function _adminLogin(body){
  if (!_checkAdmin(body)) return _json({ ok:false, error:'Kata sandi salah' });
  return _json({ ok:true });
}

function _adminSaveSettings(body){
  if (!_checkAdmin(body)) return _json({ ok:false, error:'Tidak diizinkan' });
  const s = body.settings || {};
  _saveSettings(s);
  return _json({ ok:true, data: _getSettings() });
}

function _modeAdminListPhotos(e){
  const pwd = String(e.parameter.adminPassword || '');
  if (pwd !== ADMIN_PASSWORD) return _json({ ok:false, error:'Tidak diizinkan' });
  const id = String(e.parameter.id || '').trim();
  if (!id) return _json({ ok:false, error:'id required' });
  const master = DriveApp.getFolderById(MASTER_FOLDER_ID);
  const sub = _findSubFolder(master, id);
  if (!sub) return _json({ ok:false, error:'subfolder ' + id + ' tidak ditemukan' });

  const photos = [];
  const it = sub.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    const mt = f.getMimeType();
    if (mt && mt.indexOf('image/') === 0) {
      // Resize for thumbnail (jika file kecil, langsung pakai). Untuk performa, batasi total foto.
      const b64 = Utilities.base64Encode(f.getBlob().getBytes());
      photos.push({
        id:      f.getId(),
        name:    f.getName(),
        mimeType: mt,
        size:    f.getSize(),
        dataUrl: 'data:' + mt + ';base64,' + b64
      });
    }
  }
  return _json({ ok:true, photos: photos });
}

function _adminUploadPhoto(body){
  if (!_checkAdmin(body)) return _json({ ok:false, error:'Tidak diizinkan' });
  const id = String(body.id || '').trim();
  const filename = String(body.filename || ('photo_' + Date.now() + '.jpg')).trim();
  const dataUrl = String(body.dataUrl || '');
  if (!id) return _json({ ok:false, error:'id required' });
  if (!dataUrl.startsWith('data:')) return _json({ ok:false, error:'dataUrl tidak valid' });

  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return _json({ ok:false, error:'format dataUrl salah' });
  const mime = m[1];
  const bytes = Utilities.base64Decode(m[2]);
  const blob = Utilities.newBlob(bytes, mime, filename);

  const master = DriveApp.getFolderById(MASTER_FOLDER_ID);
  let sub = _findSubFolder(master, id);
  if (!sub) sub = master.createFolder(id);
  const file = sub.createFile(blob);
  _deleteDescriptorCache(id);
  return _json({ ok:true, fileId: file.getId(), name: file.getName() });
}

function _adminDeletePhoto(body){
  if (!_checkAdmin(body)) return _json({ ok:false, error:'Tidak diizinkan' });
  const fileId = String(body.fileId || '').trim();
  if (!fileId) return _json({ ok:false, error:'fileId required' });
  try {
    const f = DriveApp.getFileById(fileId);
    let ownerId = '';
    const parents = f.getParents();
    if (parents.hasNext()) ownerId = String(parents.next().getName() || '').trim();
    f.setTrashed(true);
    if (ownerId) _deleteDescriptorCache(ownerId);
    return _json({ ok:true, ownerId: ownerId });
  } catch(e){
    return _json({ ok:false, error: String(e) });
  }
}

/* ===================== rekap Ghoib ===================== */
function rekapGhoibHarian() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const shM = ss.getSheetByName('Data_Musyrif');
  const shL = ss.getSheetByName('Log_Absensi');
  const musyrif = shM.getDataRange().getValues().slice(1).filter(r => r[0]);
  const now = new Date();
  const tgl = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');

  const sudah = new Set();
  const log = shL.getDataRange().getValues();
  for (let i = 1; i < log.length; i++) {
    const rowTgl = Utilities.formatDate(new Date(log[i][0]), TZ, 'yyyy-MM-dd');
    if (rowTgl === tgl) sudah.add(String(log[i][2]).trim());
  }
  musyrif.forEach(r => {
    const nama = String(r[1] || '').trim();
    const kelas = String(r[2] || '').trim();
    if (!sudah.has(nama)) {
      shL.appendRow([now, Utilities.formatDate(now, TZ, 'HH:mm:ss'), nama, kelas, 'Ghoib']);
    }
  });
}

function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'rekapGhoibHarian') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('rekapGhoibHarian')
    .timeBased().atHour(20).nearMinute(31).everyDays(1).inTimezone(TZ).create();
}

/* ===================== helpers ===================== */
function _findSubFolder(parent, name) {
  const direct = parent.getFoldersByName(name);
  if (direct.hasNext()) return direct.next();
  const it = parent.getFolders();
  while (it.hasNext()) {
    const f = it.next();
    const found = _findSubFolder(f, name);
    if (found) return found;
  }
  return null;
}

function _json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
