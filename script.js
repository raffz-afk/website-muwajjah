/* ===================================================================
   SISTEM ABSENSI WAJAH MUSYRIF — v6 SUPABASE EDITION
   - Frontend di Netlify
   - Data musyrif + rekap di Supabase Postgres
   - Foto di Supabase Storage
   - Cache descriptor wajah di Supabase + IndexedDB + service worker
   - Migrasi dari Google Drive lewat panel admin
   =================================================================== */

const GAS_URL = '/api';
const MODELS_URL = '/models';
const MATCH_THRESHOLD = 0.5;
const BATCH_SIZE = 6;
const CACHE_DB_NAME = 'absensi_face_cache_v6_supabase';
const CACHE_STORE   = 'descriptors';
const CACHE_VERSION = 6;
const CACHE_MAX_AGE_DAYS = 30;
const LEGACY_GAS_URL_DEFAULT = 'https://script.google.com/macros/s/AKfycbx22w__xhPEnmG2c9kYUa9bvHylnul9BybCVGN8FcDe9l8lL15BRpnediIhrrkEhf9j6w/exec';

const DEFAULT_SETTINGS = {
  absen_start: '17:00',
  absen_end:   '17:30',
  lan_prefix_whitelist: []
};
let SETTINGS = { ...DEFAULT_SETTINGS };

const $  = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const pad = (n)=> String(n).padStart(2,'0');
function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[c]));
}

const video           = $('#video');
const overlay         = $('#overlayCanvas');
const instruction     = $('#instruction');
const subInstruction  = $('#subInstruction');
const closedOverlay   = $('#closedOverlay');
const ipOverlay       = $('#ipOverlay');
const ipDetectedEl    = $('#ipDetected');

let labelsData = [];
let faceMatcher = null;
let lastRecognized = null;
let gates = { time:false, net:false, model:false };
let cameraStream = null;
let detectedLanIp = null;
let detectedPubIp = null;
let detectLock = null;
let detectLoopStarted = false;

function setDot(id, color){
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('green','red','amber');
  el.classList.add(color);
}
function setInstruction(main, sub){
  if (instruction){
    instruction.classList.remove('fade-swap');
    void instruction.offsetWidth;
    instruction.classList.add('fade-swap');
    instruction.textContent = main;
  }
  if (sub !== undefined && subInstruction) subInstruction.textContent = sub;
}


async function registerServiceWorker(){
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register('/service-worker.js');
  } catch (err) {
    console.warn('service worker gagal didaftarkan', err);
  }
}

function updateServerCacheStatus(message){
  const el = $('#serverCacheStatus');
  if (el) el.textContent = message;
}

function ensureDetectLoop(){
  if (detectLoopStarted) return;
  detectLoopStarted = true;
  loopDetect();
}

/* === CLOCK === */
function parseHM(s){
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(s||'').trim());
  if (!m) return { h:0, m:0 };
  return { h: parseInt(m[1],10)||0, m: parseInt(m[2],10)||0 };
}
function tickClock(){
  const d = new Date();
  $('#clock').textContent = d.toLocaleTimeString('id-ID', {hour12:false});
  $('#dateLabel').textContent = d.toLocaleDateString('id-ID',{weekday:'long',day:'2-digit',month:'long',year:'numeric'});
  const st = parseHM(SETTINGS.absen_start), en = parseHM(SETTINGS.absen_end);
  $('#windowLabel').textContent = `${pad(st.h)}:${pad(st.m)} – ${pad(en.h)}:${pad(en.m)}`;
  checkTimeGate(d);
}
setInterval(tickClock, 1000); tickClock();

function checkTimeGate(d){
  const st = parseHM(SETTINGS.absen_start), en = parseHM(SETTINGS.absen_end);
  const mins  = d.getHours()*60 + d.getMinutes();
  const start = st.h*60 + st.m, end = en.h*60 + en.m;
  const wasOpen = gates.time;
  gates.time = mins >= start && mins <= end;
  const stEl = $('#statusTime');
  if (gates.time){
    stEl.textContent = 'Sesi terbuka'; setDot('dotTime','green');
    closedOverlay && closedOverlay.classList.add('hidden');
    closedOverlay && closedOverlay.classList.remove('flex');
  } else {
    stEl.textContent = 'Sesi tertutup'; setDot('dotTime','red');
    if (closedOverlay){ closedOverlay.classList.remove('hidden'); closedOverlay.classList.add('flex'); }
  }
  if (wasOpen !== gates.time) refreshInstruction();
}

/* === IP DETECTION (LAN + PUBLIK) === */
function isPrivateIp(ip){
  if (!ip) return false;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) return true;
  return false;
}

function getLanIp(){
  return new Promise(resolve=>{
    let pc;
    try {
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
      });
    } catch(e){ return resolve(null); }
    try { pc.createDataChannel(''); } catch(e){}
    pc.createOffer().then(o=>pc.setLocalDescription(o)).catch(()=>{});
    const found = [];
    const timer = setTimeout(()=>{
      try{pc.close();}catch(_){}
      resolve(found.find(isPrivateIp) || found[0] || null);
    }, 3500);
    pc.onicecandidate = (e)=>{
      if (!e.candidate) return;
      const m = /([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})/.exec(e.candidate.candidate);
      if (m){
        const ip = m[1];
        if (ip.endsWith('.0') || ip.endsWith('.255')) return;
        if (!found.includes(ip)) found.push(ip);
      }
    };
  });
}

async function getPublicIp(){
  const urls = [
    'https://api.ipify.org?format=json',
    'https://ipapi.co/json/',
    'https://ipinfo.io/json'
  ];
  for (const u of urls){
    try {
      const ctrl = new AbortController();
      const t = setTimeout(()=> ctrl.abort(), 4000);
      const r = await fetch(u, { signal: ctrl.signal }).then(r=>r.json());
      clearTimeout(t);
      const ip = r.ip || r.query;
      if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
    } catch(_){}
  }
  return null;
}

async function detectAllIps(force=false){
  if (detectLock && !force) return detectLock;
  detectLock = (async () => {
    const [lan, pub] = await Promise.all([
      getLanIp().catch(()=>null),
      getPublicIp().catch(()=>null)
    ]);
    detectedLanIp = lan;
    detectedPubIp = pub;
    if ($('#adminCurrentIp')) $('#adminCurrentIp').textContent = lan || 'diblok browser';
    if ($('#adminPublicIp'))  $('#adminPublicIp').textContent  = pub || 'tidak terdeteksi';
    return { lan, pub };
  })();
  return detectLock;
}

async function checkNetworkGate(){
  const stEl = $('#statusIp');
  const wl = SETTINGS.lan_prefix_whitelist || [];
  await detectAllIps();
  if (!wl.length){
    gates.net = true;
    stEl.textContent = 'Tidak diwajibkan';
    setDot('dotIp','green');
    ipOverlay && ipOverlay.classList.add('hidden');
    ipOverlay && ipOverlay.classList.remove('flex');
    return;
  }
  const candidates = [detectedLanIp, detectedPubIp].filter(Boolean);
  const matchedIp  = candidates.find(ip => wl.some(p => ip.startsWith(p)));
  if (matchedIp){
    gates.net = true;
    stEl.textContent = 'WiFi kantor (' + matchedIp + ')';
    setDot('dotIp','green');
    ipOverlay && ipOverlay.classList.add('hidden');
    ipOverlay && ipOverlay.classList.remove('flex');
  } else {
    gates.net = false;
    const info = (detectedLanIp ? 'LAN ' + detectedLanIp : 'LAN diblok')
               + ' · ' + (detectedPubIp ? 'Publik ' + detectedPubIp : 'Publik n/a');
    stEl.textContent = 'Bukan WiFi kantor';
    setDot('dotIp','red');
    if (ipOverlay){ ipOverlay.classList.remove('hidden'); ipOverlay.classList.add('flex'); }
    ipDetectedEl && (ipDetectedEl.textContent = info);
  }
}

/* === SETTINGS === */
async function loadSettings(){
  try {
    const res = await fetch(`${GAS_URL}?mode=settings`).then(r=>r.json());
    if (res.ok && res.data){
      SETTINGS = {
        absen_start: res.data.absen_start || DEFAULT_SETTINGS.absen_start,
        absen_end:   res.data.absen_end   || DEFAULT_SETTINGS.absen_end,
        lan_prefix_whitelist: Array.isArray(res.data.lan_prefix_whitelist)
          ? res.data.lan_prefix_whitelist : DEFAULT_SETTINGS.lan_prefix_whitelist
      };
    }
  } catch(e){ console.warn('loadSettings gagal, pakai default', e); }
  $('#setStart')     && ($('#setStart').value     = SETTINGS.absen_start);
  $('#setEnd')       && ($('#setEnd').value       = SETTINGS.absen_end);
  $('#setWhitelist') && ($('#setWhitelist').value = (SETTINGS.lan_prefix_whitelist||[]).join(', '));
}

/* === INDEXEDDB CACHE === */
function openCacheDb(){
  return new Promise((resolve, reject)=>{
    const req = indexedDB.open(CACHE_DB_NAME, CACHE_VERSION);
    req.onupgradeneeded = (e)=>{
      const db = e.target.result;
      if (db.objectStoreNames.contains(CACHE_STORE)) db.deleteObjectStore(CACHE_STORE);
      db.createObjectStore(CACHE_STORE, { keyPath: 'id' });
    };
    req.onsuccess = (e)=> resolve(e.target.result);
    req.onerror   = (e)=> reject(e.target.error);
  });
}
async function cacheGetAll(){
  const db = await openCacheDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(CACHE_STORE,'readonly');
    const req = tx.objectStore(CACHE_STORE).getAll();
    req.onsuccess = (e)=> resolve(e.target.result || []);
    req.onerror   = (e)=> reject(e.target.error);
  });
}
async function cachePut(record){
  const db = await openCacheDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(CACHE_STORE,'readwrite');
    tx.objectStore(CACHE_STORE).put(record);
    tx.oncomplete = ()=> resolve();
    tx.onerror = (e)=> reject(e.target.error);
  });
}
async function cacheClear(){
  const db = await openCacheDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(CACHE_STORE,'readwrite');
    tx.objectStore(CACHE_STORE).clear();
    tx.oncomplete = ()=> resolve();
    tx.onerror = (e)=> reject(e.target.error);
  });
}
async function cacheRemove(id){
  const db = await openCacheDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(CACHE_STORE,'readwrite');
    tx.objectStore(CACHE_STORE).delete(id);
    tx.oncomplete = ()=> resolve();
    tx.onerror = (e)=> reject(e.target.error);
  });
}
async function safeGetCache(){ try { return await cacheGetAll(); } catch(_) { return []; } }
const descToArr = (d) => Array.from(d);
const arrToDesc = (a) => new Float32Array(a);


function normalizeDescriptorRecord(item){
  if (!item || !item.id || !Array.isArray(item.descs)) return null;
  const descs = item.descs
    .filter(arr => Array.isArray(arr) && arr.length)
    .map(arr => arr.map(Number).filter(Number.isFinite))
    .filter(arr => arr.length);
  if (!descs.length) return null;
  return { id: String(item.id), descs, ts: Number(item.ts || Date.now()) };
}

async function fetchLabels(){
  const labelsRes = await fetch(`${GAS_URL}?mode=labels`, { cache: 'no-store' }).then(r=>r.json());
  if (!labelsRes.ok) throw new Error(labelsRes.error || 'gagal load labels');
  labelsData = labelsRes.data || [];
  return labelsData;
}

async function postAdminAction(payload){
  const res = await fetch(GAS_URL, {
    method:'POST',
    body: JSON.stringify({ ...payload, adminPassword: adminPwd })
  }).then(r=>r.json());
  if (!res.ok) throw new Error(res.error || 'gagal memproses permintaan admin');
  return res;
}

async function fetchImagesForId(id){
  const res = await fetch(`${GAS_URL}?mode=images&id=${encodeURIComponent(id)}`, { cache: 'no-store' }).then(r=>r.json());
  if (!res.ok) throw new Error(res.error || ('gagal memuat foto ' + id));
  return Array.isArray(res.images) ? res.images : [];
}

async function computeDescriptorsFromDataUrls(dataUrls){
  const descs = [];
  for (const dataUrl of dataUrls){
    try {
      const img = await faceapi.fetchImage(dataUrl);
      const d = await faceapi.detectSingleFace(img, new faceapi.TinyFaceDetectorOptions())
        .withFaceLandmarks().withFaceDescriptor();
      if (d) descs.push(descToArr(d.descriptor));
    } catch(_){ }
  }
  return descs;
}

async function computeDescriptorsForId(id){
  const dataUrls = await fetchImagesForId(id);
  if (!dataUrls.length) return [];
  return computeDescriptorsFromDataUrls(dataUrls);
}

async function fetchRemoteDescriptors(){
  const res = await fetch(`${GAS_URL}?mode=descriptors`, { cache: 'no-store' }).then(r=>r.json());
  if (!res.ok) throw new Error(res.error || 'gagal memuat cache descriptor server');
  const items = Array.isArray(res.data) ? res.data.map(normalizeDescriptorRecord).filter(Boolean) : [];
  return items;
}

async function persistDescriptorRecords(records){
  for (const record of records){
    await cachePut(record);
  }
}

function buildMatcherFromEntries(entries){
  const entryMap = new Map(entries.map(e => [String(e.id), e]));
  const finalDesc = [];
  for (const label of labelsData){
    const cached = entryMap.get(String(label.id));
    if (!cached || !Array.isArray(cached.descs) || !cached.descs.length) continue;
    try {
      finalDesc.push(new faceapi.LabeledFaceDescriptors(label.id, cached.descs.map(arrToDesc)));
    } catch(_){ }
  }
  if (!finalDesc.length) return 0;
  faceMatcher = new faceapi.FaceMatcher(finalDesc, MATCH_THRESHOLD);
  gates.model = true;
  setDot('dotModel','green');
  setInstruction('Arahkan wajah ke kamera', 'Pastikan wajah jelas & terang.');
  ensureDetectLoop();
  return finalDesc.length;
}

async function hydrateMatcherFromLocalCache(statusPrefix='Siap'){
  const cache = await safeGetCache();
  if (!cache.length) return 0;
  const count = buildMatcherFromEntries(cache);
  if (count){
    $('#statusModel').textContent = `${statusPrefix} (${count}/${labelsData.length})`;
    refreshCount();
  }
  return count;
}

async function warmMissingDescriptorsFromImages(needFetch, onProgress){
  let done = 0, failed = 0;
  for (let i = 0; i < needFetch.length; i += BATCH_SIZE){
    const batch = needFetch.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (m) => {
      try {
        const descs = await computeDescriptorsForId(m.id);
        if (descs.length){
          await cachePut({ id: m.id, descs, ts: Date.now() });
          done++;
        } else failed++;
      } catch(_){ failed++; }
      if (onProgress) onProgress(done, failed, needFetch.length);
    }));
  }
  return { done, failed };
}

async function syncFaceCacheToServer(targetIds, opts = {}){
  if (!adminPwd) throw new Error('Login admin terlebih dahulu');
  const ids = (Array.isArray(targetIds) && targetIds.length)
    ? targetIds.map(String)
    : labelsData.map(x => String(x.id));
  if (!ids.length) return { success:0, fail:0 };

  let success = 0;
  let fail = 0;
  updateServerCacheStatus(`sinkron cache server 0/${ids.length}…`);

  for (let i = 0; i < ids.length; i += Math.max(2, Math.min(BATCH_SIZE, 4))){
    const batch = ids.slice(i, i + Math.max(2, Math.min(BATCH_SIZE, 4)));
    await Promise.all(batch.map(async (id) => {
      try {
        const descs = await computeDescriptorsForId(id);
        const res = await fetch(GAS_URL, {
          method:'POST',
          body: JSON.stringify({
            action: 'admin_upsert_descriptors',
            adminPassword: adminPwd,
            id,
            descs
          })
        }).then(r=>r.json());
        if (!res.ok) throw new Error(res.error || 'gagal simpan descriptor server');
        if (descs.length) await cachePut({ id, descs, ts: Date.now() });
        else await cacheRemove(id);
        success++;
      } catch(err){
        console.warn('sync descriptor gagal', id, err);
        fail++;
      }
      updateServerCacheStatus(`sinkron cache server ${success + fail}/${ids.length}…`);
    }));
  }

  await updateCacheStatus();
  const finalLocalCount = await hydrateMatcherFromLocalCache('Siap');
  if (success && finalLocalCount) refreshCount();
  updateServerCacheStatus(`cache server siap · ${success} sukses${fail ? ` · ${fail} gagal` : ''}`);
  if (!opts.silentToast) {
    toast(`☁ Cache server tersinkron ${success} data${fail ? ` · ${fail} gagal` : ''}`, fail ? 'info' : 'success');
  }
  return { success, fail };
}

async function updateCacheStatus(){
  const el = $('#cacheStatus'); if (!el) return;
  try {
    const all = await cacheGetAll();
    if (!all.length){
      el.textContent = 'Belum ada cache. Setelah migrasi selesai, browser akan menyimpan cache wajah di perangkat ini.';
      return;
    }
    const oldest = Math.min(...all.map(x=>x.ts||0));
    const ageH = Math.round((Date.now()-oldest)/3600000);
    el.textContent = `${all.length} wajah ter-cache · termuda ${ageH<24?ageH+' jam':Math.round(ageH/24)+' hari'} yang lalu`;
  } catch(e){ el.textContent = 'Cache tidak tersedia'; }
}

/* === BOOT === */

async function boot(){
  await registerServiceWorker();
  await loadSettings();
  tickClock();
  checkNetworkGate();
  updateServerCacheStatus('cache server belum dicek…');
  try {
    $('#statusModel').textContent = 'Memuat model…';
    setDot('dotModel','amber');
    setInstruction('Memuat model AI…', 'Sebentar ya…');

    const modelP = (async () => {
      await faceapi.nets.tinyFaceDetector.loadFromUri(MODELS_URL);
      await faceapi.nets.faceLandmark68Net.loadFromUri(MODELS_URL);
      await faceapi.nets.faceRecognitionNet.loadFromUri(MODELS_URL);
    })();
    const cameraP = startCamera().catch(e => console.warn('camera err', e));
    const labelsP = fetchLabels();

    await Promise.all([modelP, cameraP, labelsP]);

    const localCount = await hydrateMatcherFromLocalCache('Siap lokal');
    await updateCacheStatus();

    let remoteCount = 0;
    try {
      const remoteRecords = await fetchRemoteDescriptors();
      if (remoteRecords.length){
        await persistDescriptorRecords(remoteRecords);
        remoteCount = await hydrateMatcherFromLocalCache('Siap server');
        updateServerCacheStatus(`cache server aktif · ${remoteRecords.length} data descriptor`);
      } else {
        updateServerCacheStatus('cache server belum dibuat. Gunakan tombol sinkron di admin.');
      }
    } catch (err) {
      console.warn('descriptor server belum siap', err);
      updateServerCacheStatus('cache server belum tersedia. Sistem pakai cache browser / fallback foto Supabase.');
    }

    const cacheAfterRemote = await safeGetCache();
    const cacheMap = {};
    cacheAfterRemote.forEach(c => { cacheMap[c.id] = c; });
    const validIds = new Set(labelsData.map(l => l.id));

    for (const c of cacheAfterRemote){
      if (!validIds.has(c.id)){
        try { await cacheRemove(c.id); } catch(_){}
      }
    }

    const cutoff = Date.now() - CACHE_MAX_AGE_DAYS * 86400000;
    const needFetch = labelsData.filter(l => {
      const c = cacheMap[l.id];
      return !c || !c.descs || !c.descs.length || (c.ts || 0) < cutoff;
    });

    if (!needFetch.length){
      await updateCacheStatus();
      if (!labelsData.length) {
        $('#statusModel').textContent = 'Menunggu migrasi data';
        setInstruction('Admin perlu migrasi data dulu', 'Login admin lalu jalankan migrasi dari Google Drive lama.');
        return;
      }
      if (!localCount && !remoteCount) {
        $('#statusModel').textContent = `Siap (${labelsData.length}/${labelsData.length})`;
      }
      return;
    }

    if (!faceMatcher){
      $('#statusModel').textContent = `Memuat ${needFetch.length} wajah…`;
      setInstruction(`Memuat wajah ${needFetch.length}…`, 'Setelah cache server dibuat, buka berikutnya akan jauh lebih cepat.');
    } else {
      $('#statusModel').textContent = `Melengkapi cache ${needFetch.length} wajah…`;
    }

    await warmMissingDescriptorsFromImages(needFetch, (done, failed, total) => {
      $('#statusModel').textContent = faceMatcher
        ? `Melengkapi cache ${done + failed}/${total}`
        : `Cache wajah ${done + failed}/${total}`;
      if (!faceMatcher) {
        setInstruction(`Memuat wajah ${done + failed}/${total}…`, 'Setelah ini browser akan lebih cepat.');
      }
    });

    const finalCount = await hydrateMatcherFromLocalCache('Siap');
    await updateCacheStatus();
    if (finalCount){
      toast(`✅ ${finalCount} wajah siap`, 'success');
    } else {
      throw new Error('Tidak ada wajah referensi terbaca');
    }
  } catch(err){
    console.error(err);
    $('#statusModel').textContent = 'Gagal muat model AI';
    setDot('dotModel','red');
    setInstruction('⛔ ' + (err.message || 'Gagal memuat sistem'),
      'Periksa folder /models di hosting, koneksi, dan cache descriptor server.');
  }
}

async function startCamera(){

  if (cameraStream) return;
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:'user' }, audio:false });
    video.srcObject = cameraStream;
    await new Promise(r=> video.onloadedmetadata = r);
    overlay.width  = video.videoWidth;
    overlay.height = video.videoHeight;
  } catch(e){
    setInstruction('⛔ Kamera gagal dibuka', 'Izinkan akses kamera di browser.');
    throw e;
  }
}

async function loopDetect(){
  const ctx = overlay.getContext('2d');
  const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 });
  setInterval(async ()=>{
    if (!faceMatcher) return;
    const det = await faceapi.detectSingleFace(video, opts).withFaceLandmarks().withFaceDescriptor();
    ctx.clearRect(0,0,overlay.width,overlay.height);
    if (!det){
      lastRecognized = null;
      $('#recogName').textContent = '—';
      $('#recogClass').textContent = '—';
      return;
    }
    const best = faceMatcher.findBestMatch(det.descriptor);
    const box = det.detection.box;
    ctx.lineWidth = 3;
    if (best.label !== 'unknown'){
      const m = labelsData.find(x=>x.id===best.label);
      lastRecognized = m;
      ctx.strokeStyle = '#22c55e';
      ctx.strokeRect(box.x, box.y, box.width, box.height);
      $('#recogName').textContent  = m ? m.nama  : best.label;
      $('#recogClass').textContent = m ? `${m.kelas} · jarak ${best.distance.toFixed(2)}` : '';
    } else {
      lastRecognized = null;
      ctx.strokeStyle = '#f43f5e';
      ctx.strokeRect(box.x, box.y, box.width, box.height);
      $('#recogName').textContent = 'Tidak dikenali';
      $('#recogClass').textContent = '—';
    }
  }, 700);
}

function refreshInstruction(){
  if (!gates.time){
    const st = parseHM(SETTINGS.absen_start), en = parseHM(SETTINGS.absen_end);
    setInstruction('Sesi absensi sedang ditutup',
      `Buka kembali pada ${pad(st.h)}:${pad(st.m)} – ${pad(en.h)}:${pad(en.m)}.`);
  } else if (!gates.net){
    setInstruction('Jaringan tidak diizinkan', 'Sambungkan ke WiFi kantor.');
  } else if (!gates.model){
    setInstruction('Memuat model AI…', 'Mohon tunggu.');
  } else {
    setInstruction('Arahkan wajah ke kamera', 'Pastikan wajah terlihat jelas & pencahayaan cukup.');
  }
}

document.querySelectorAll('.status-btn').forEach(btn=>{
  btn.addEventListener('click', async ()=>{
    const status = btn.dataset.status;
    if (!gateOpen()) return;
    if (!lastRecognized) return toast('Wajah belum dikenali','error');
    btn.disabled = true;
    try {
      const res = await fetch(GAS_URL, {
        method:'POST',
        body: JSON.stringify({ ...lastRecognized, status })
      }).then(r=>r.json());
      if (res.ok){ toast('✅ ' + res.message, 'success'); refreshCount(); }
      else toast('⛔ ' + (res.error || 'gagal kirim'), 'error');
    } catch(e){ toast('⛔ gagal kirim: '+e.message,'error'); }
    finally { setTimeout(()=> btn.disabled=false, 1500); }
  });
});

function gateOpen(){
  if (!gates.time){ toast('⛔ Di luar jam absen','error'); return false; }
  if (!gates.net){  toast('⛔ Tidak terhubung WiFi kantor','error'); return false; }
  if (!gates.model){ toast('⛔ Model belum siap','error'); return false; }
  return true;
}

let toastT;
function toast(msg, type){
  const t = $('#toast'); if (!t) return;
  t.textContent = msg;
  t.classList.remove('success','error','info');
  t.classList.add(type === 'success' ? 'success' : type === 'error' ? 'error' : 'info');
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(()=> t.classList.remove('show'), 2800);
}

async function refreshCount(){
  try {
    const res = await fetch(`${GAS_URL}?mode=recap&range=today`).then(r=>r.json());
    if (res.ok){
      const n = (res.data || []).filter(x => String(x.status||'').toLowerCase() !== 'ghoib').length;
      $('#countLabel').textContent = `${n} musyrif`;
    }
  } catch(e){}
}

/* === REKAP === */
const recapModal   = $('#recapModal');
const recapLoading = $('#recapLoading');
const recapContent = $('#recapContent');
const recapError   = $('#recapError');
let currentTab = 'today';
let cacheRecap = {};

$('#btnOpenRecap').addEventListener('click', ()=> openRecap('today'));
$('#btnCloseRecap').addEventListener('click', closeRecap);
recapModal.addEventListener('click', (e)=>{ if (e.target === recapModal) closeRecap(); });
$$('.tab-btn[data-tab]').forEach(b=> b.addEventListener('click', ()=> switchTab(b.dataset.tab)));
$('#btnRefreshRecap').addEventListener('click', ()=>{ cacheRecap = {}; loadRecap(currentTab, true); });

function openRecap(tab){ recapModal.classList.add('show'); switchTab(tab || 'today'); }
function closeRecap(){ recapModal.classList.remove('show'); }
function switchTab(tab){
  currentTab = tab;
  $$('.tab-btn[data-tab]').forEach(b=> b.classList.toggle('active', b.dataset.tab === tab));
  loadRecap(tab);
}

async function loadRecap(tab, force=false){
  recapError.classList.add('hidden'); recapContent.classList.add('hidden');
  recapLoading.classList.remove('hidden');
  try {
    let rangeParam = 'today';
    if (tab === 'week')    rangeParam = 'week';
    if (tab === 'all')     rangeParam = 'all';
    if (tab === 'summary') rangeParam = 'all';
    let rows;
    if (!force && cacheRecap[rangeParam]) rows = cacheRecap[rangeParam];
    else {
      const res = await fetch(`${GAS_URL}?mode=recap&range=${rangeParam}`).then(r=>r.json());
      if (!res.ok) throw new Error(res.error || 'gagal memuat rekap');
      rows = res.data || [];
      cacheRecap[rangeParam] = rows;
    }
    if (tab === 'summary') renderSummary(rows); else renderTable(rows);
    recapLoading.classList.add('hidden'); recapContent.classList.remove('hidden');
  } catch(err){
    recapLoading.classList.add('hidden');
    recapError.textContent = '⛔ ' + (err.message || 'gagal memuat');
    recapError.classList.remove('hidden');
  }
}
function badgeFor(status){
  const s = String(status||'').toLowerCase();
  if (s === 'hadir') return '<span class="badge badge-hadir">Hadir</span>';
  if (s === 'izin')  return '<span class="badge badge-izin">Izin</span>';
  if (s === 'sakit') return '<span class="badge badge-sakit">Sakit</span>';
  if (s === 'ghoib') return '<span class="badge badge-ghoib">Ghoib</span>';
  return `<span class="badge badge-ghoib">${escapeHtml(status||'-')}</span>`;
}
function renderTable(rows){
  if (!rows.length){
    recapContent.innerHTML = `<div class="text-center py-10 text-emerald-200/70 text-sm">Belum ada data pada rentang ini.</div>`;
    return;
  }
  let html = `<div class="overflow-x-auto rounded-xl border border-emerald-500/15">
    <table class="recap-table"><thead><tr>
      <th>Tanggal</th><th>Jam</th><th>Nama</th><th>Kelas</th><th>Status</th>
    </tr></thead><tbody>`;
  const sorted = rows.slice().sort((a,b)=>{
    const ad = new Date(a.tanggal + 'T' + (a.jam||'00:00:00'));
    const bd = new Date(b.tanggal + 'T' + (b.jam||'00:00:00'));
    return bd - ad;
  });
  for (const r of sorted){
    html += `<tr>
      <td>${escapeHtml(r.tanggal||'')}</td><td>${escapeHtml(r.jam||'')}</td>
      <td>${escapeHtml(r.nama||'')}</td><td>${escapeHtml(r.kelas||'')}</td>
      <td>${badgeFor(r.status)}</td>
    </tr>`;
  }
  html += '</tbody></table></div>';
  html += `<p class="text-[11px] text-emerald-200/60 mt-3">Total baris: ${rows.length}</p>`;
  recapContent.innerHTML = html;
}
function renderSummary(rows){
  const perStatus = { Hadir:0, Izin:0, Sakit:0, Ghoib:0 };
  const perOrang = {};
  for (const r of rows){
    const st = String(r.status||'').trim();
    if (perStatus[st] !== undefined) perStatus[st]++;
    const nm = r.nama || '-';
    if (!perOrang[nm]) perOrang[nm] = { Hadir:0, Izin:0, Sakit:0, Ghoib:0, kelas: r.kelas || '' };
    if (perOrang[nm][st] !== undefined) perOrang[nm][st]++;
  }
  const cards = `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
      <div class="glass rounded-xl p-3"><p class="text-[11px] uppercase text-emerald-200/60">Hadir</p><p class="text-xl font-bold text-emerald-300">${perStatus.Hadir}</p></div>
      <div class="glass rounded-xl p-3"><p class="text-[11px] uppercase text-amber-200/70">Izin</p><p class="text-xl font-bold text-amber-300">${perStatus.Izin}</p></div>
      <div class="glass rounded-xl p-3"><p class="text-[11px] uppercase text-rose-200/70">Sakit</p><p class="text-xl font-bold text-rose-300">${perStatus.Sakit}</p></div>
      <div class="glass rounded-xl p-3"><p class="text-[11px] uppercase text-slate-200/70">Ghoib</p><p class="text-xl font-bold text-slate-200">${perStatus.Ghoib}</p></div>
    </div>
    <p class="text-[12px] text-emerald-200/70 mb-2">Total catatan: <b>${rows.length}</b></p>`;
  let table = `<div class="overflow-x-auto rounded-xl border border-emerald-500/15">
    <table class="recap-table"><thead><tr>
      <th>Nama</th><th>Kelas</th><th>Hadir</th><th>Izin</th><th>Sakit</th><th>Ghoib</th>
    </tr></thead><tbody>`;
  const names = Object.keys(perOrang).sort((a,b)=> perOrang[b].Hadir - perOrang[a].Hadir);
  for (const nm of names){
    const o = perOrang[nm];
    table += `<tr>
      <td>${escapeHtml(nm)}</td><td>${escapeHtml(o.kelas)}</td>
      <td>${o.Hadir}</td><td>${o.Izin}</td><td>${o.Sakit}</td><td>${o.Ghoib}</td>
    </tr>`;
  }
  if (!names.length) table += `<tr><td colspan="6" class="text-center text-emerald-200/60 py-6">Belum ada data.</td></tr>`;
  table += '</tbody></table></div>';
  recapContent.innerHTML = cards + table;
}

/* === ADMIN === */
const adminLoginModal = $('#adminLoginModal');
const adminPanelModal = $('#adminPanelModal');
let adminPwd = '';
let currentMusyrifId = null;

$('#btnOpenAdmin').addEventListener('click', () => {
  if (adminPwd){ openAdminPanel(); return; }
  openAdminLogin();
});
$('#btnCloseAdminLogin').addEventListener('click', closeAdminLogin);
$('#btnAdminLoginCancel').addEventListener('click', closeAdminLogin);
adminLoginModal.addEventListener('click', e => { if (e.target === adminLoginModal) closeAdminLogin(); });
$('#btnAdminLoginSubmit').addEventListener('click', submitAdminLogin);
$('#adminPwdInput').addEventListener('keydown', e => { if (e.key === 'Enter') submitAdminLogin(); });
$('#btnCloseAdminPanel').addEventListener('click', closeAdminPanel);
adminPanelModal.addEventListener('click', e => { if (e.target === adminPanelModal) closeAdminPanel(); });
$('#btnAdminLogout').addEventListener('click', () => {
  adminPwd = ''; toast('Berhasil logout admin', 'info'); closeAdminPanel();
});
$$('.tab-btn[data-admin-tab]').forEach(b => {
  b.addEventListener('click', () => switchAdminTab(b.dataset.adminTab));
});

function openAdminLogin(){
  $('#adminPwdInput').value = '';
  $('#adminLoginError').classList.add('hidden');
  adminLoginModal.classList.add('show');
  setTimeout(()=> $('#adminPwdInput').focus(), 100);
}
function closeAdminLogin(){ adminLoginModal.classList.remove('show'); }

async function submitAdminLogin(){
  const pwd = $('#adminPwdInput').value.trim();
  if (!pwd) return;
  $('#btnAdminLoginSubmit').disabled = true;
  try {
    const res = await fetch(GAS_URL, {
      method:'POST',
      body: JSON.stringify({ action:'admin_login', adminPassword: pwd })
    }).then(r=>r.json());
    if (res.ok){
      adminPwd = pwd; closeAdminLogin(); openAdminPanel();
      toast('Selamat datang, Admin', 'success');
    } else {
      $('#adminLoginError').textContent = '⛔ ' + (res.error || 'Kata sandi salah');
      $('#adminLoginError').classList.remove('hidden');
    }
  } catch(e){
    $('#adminLoginError').textContent = '⛔ Gagal verifikasi: ' + e.message;
    $('#adminLoginError').classList.remove('hidden');
  } finally { $('#btnAdminLoginSubmit').disabled = false; }
}

function openAdminPanel(){
  adminPanelModal.classList.add('show');
  $('#setStart').value     = SETTINGS.absen_start;
  $('#setEnd').value       = SETTINGS.absen_end;
  $('#setWhitelist').value = (SETTINGS.lan_prefix_whitelist||[]).join(', ');
  $('#adminCurrentIp').textContent = detectedLanIp || 'mendeteksi…';
  $('#adminPublicIp').textContent  = detectedPubIp || 'mendeteksi…';
  if (!detectedLanIp || !detectedPubIp) detectAllIps(true);
  updateCacheStatus();
  switchAdminTab('settings');
}
function closeAdminPanel(){ adminPanelModal.classList.remove('show'); }
function switchAdminTab(tab){
  $$('.tab-btn[data-admin-tab]').forEach(b => b.classList.toggle('active', b.dataset.adminTab === tab));
  $('#adminTabSettings').classList.toggle('hidden', tab !== 'settings');
  $('#adminTabPhotos').classList.toggle('hidden', tab !== 'photos');
  if (tab === 'photos') loadMusyrifList();
}

$('#btnSetReload').addEventListener('click', async () => {
  await loadSettings(); toast('Pengaturan dimuat ulang', 'info');
});
$('#btnSetSave').addEventListener('click', async () => {
  const start = $('#setStart').value.trim();
  const end   = $('#setEnd').value.trim();
  const wlRaw = $('#setWhitelist').value.trim();
  const wl = wlRaw ? wlRaw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean) : [];
  $('#btnSetSave').disabled = true;
  try {
    const res = await fetch(GAS_URL, {
      method:'POST',
      body: JSON.stringify({
        action: 'admin_save_settings',
        adminPassword: adminPwd,
        settings: {
          absen_start: start || DEFAULT_SETTINGS.absen_start,
          absen_end:   end   || DEFAULT_SETTINGS.absen_end,
          lan_prefix_whitelist: wl
        }
      })
    }).then(r=>r.json());
    if (res.ok){
      SETTINGS.absen_start = start || DEFAULT_SETTINGS.absen_start;
      SETTINGS.absen_end   = end   || DEFAULT_SETTINGS.absen_end;
      SETTINGS.lan_prefix_whitelist = wl;
      tickClock(); checkNetworkGate();
      toast('✅ Pengaturan tersimpan', 'success');
    } else toast('⛔ ' + (res.error || 'gagal simpan'), 'error');
  } catch(e){ toast('⛔ ' + e.message, 'error'); }
  finally { $('#btnSetSave').disabled = false; }
});

function addPrefixToWhitelist(ip){
  if (!ip){ toast('IP belum terdeteksi', 'error'); return; }
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.)/.exec(ip);
  if (!m){ toast('Format IP tidak dikenali', 'error'); return; }
  const prefix = m[1];
  const cur = $('#setWhitelist').value.trim();
  const list = cur ? cur.split(/[\s,]+/).map(s=>s.trim()).filter(Boolean) : [];
  if (!list.includes(prefix)) list.push(prefix);
  $('#setWhitelist').value = list.join(', ');
  toast('Prefix ditambahkan: ' + prefix, 'success');
}
$('#btnCopyIpPrefix').addEventListener('click', () => addPrefixToWhitelist(detectedLanIp));
$('#btnCopyPublicIpPrefix').addEventListener('click', () => addPrefixToWhitelist(detectedPubIp));

$('#btnClearFaceCache').addEventListener('click', async () => {
  if (!confirm('Hapus cache wajah di browser ini? Berikutnya descriptor wajah akan diunduh ulang dari server.')) return;
  try {
    await cacheClear(); await updateCacheStatus();
    toast('✅ Cache wajah dihapus. Refresh halaman untuk muat ulang.', 'success');
  } catch(e){ toast('⛔ ' + e.message, 'error'); }
});

$('#btnSyncServerFaceCache').addEventListener('click', async () => {
  const btn = $('#btnSyncServerFaceCache');
  btn.disabled = true;
  try {
    if (!labelsData.length) await fetchLabels();
    await syncFaceCacheToServer([], { silentToast:false });
  } catch (e) {
    toast('⛔ ' + e.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function setMigrationStatus(msg){
  const el = $('#migrationStatus');
  if (el) el.textContent = msg;
}

async function fetchLegacyJson(baseUrl, params){
  const url = new URL(baseUrl || LEGACY_GAS_URL_DEFAULT);
  Object.entries(params || {}).forEach(([k,v]) => {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  });
  return fetch(url.toString(), { cache:'no-store' }).then(r=>r.json());
}

function chunkArray(arr, size){
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

$('#legacyGasUrl') && ($('#legacyGasUrl').value = LEGACY_GAS_URL_DEFAULT);

$('#btnMigrateLegacy')?.addEventListener('click', async () => {
  if (!adminPwd) return toast('Login admin terlebih dahulu', 'error');
  const btn = $('#btnMigrateLegacy');
  const legacyGasUrl = ($('#legacyGasUrl')?.value || LEGACY_GAS_URL_DEFAULT).trim();
  const legacyAdminPassword = ($('#legacyAdminPassword')?.value || adminPwd).trim();
  if (!legacyGasUrl) return toast('URL Apps Script lama wajib diisi', 'error');
  if (!confirm('Migrasi ini akan menyalin data dari Google Drive lama ke Supabase. Lanjutkan?')) return;

  btn.disabled = true;
  try {
    setMigrationStatus('Mengambil daftar musyrif dari sistem lama…');
    const [legacyLabels, legacySettings, legacyRecap] = await Promise.all([
      fetchLegacyJson(legacyGasUrl, { mode:'labels' }),
      fetchLegacyJson(legacyGasUrl, { mode:'settings' }),
      fetchLegacyJson(legacyGasUrl, { mode:'recap', range:'all' })
    ]);

    if (!legacyLabels.ok) throw new Error(legacyLabels.error || 'gagal membaca daftar musyrif lama');
    const musyrif = legacyLabels.data || [];
    await postAdminAction({ action:'admin_upsert_musyrif', items: musyrif });
    if (legacySettings.ok && legacySettings.data) {
      await postAdminAction({ action:'admin_save_settings', settings: legacySettings.data });
    }
    if (legacyRecap.ok) {
      const recapRows = legacyRecap.data || [];
      const batches = chunkArray(recapRows, 300);
      for (let i = 0; i < batches.length; i++) {
        setMigrationStatus(`Mengimpor rekap absensi ${i+1}/${batches.length}…`);
        await postAdminAction({ action:'admin_import_logs', logs: batches[i], clear: i === 0 });
      }
    }

    labelsData = musyrif;
    setMigrationStatus(`Menghitung dan mengunggah ${musyrif.length} wajah ke Supabase…`);

    for (let i = 0; i < musyrif.length; i++){
      const person = musyrif[i];
      setMigrationStatus(`Migrasi ${i+1}/${musyrif.length}: ${person.nama || person.id}`);
      await postAdminAction({ action:'admin_reset_photos', id: person.id });
      const photosRes = await fetchLegacyJson(legacyGasUrl, {
        mode:'admin_list_photos',
        id: person.id,
        adminPassword: legacyAdminPassword
      });
      if (!photosRes.ok) throw new Error(photosRes.error || (`gagal membaca foto lama untuk ${person.id}`));
      const photos = photosRes.photos || [];
      const rawDataUrls = photos.map(p => p.dataUrl).filter(Boolean);
      const compressed = [];
      for (let j = 0; j < rawDataUrls.length; j++){
        const dataUrl = await compressDataUrl(rawDataUrls[j], 800, 0.85);
        compressed.push(dataUrl);
        await postAdminAction({
          action:'admin_upload_photo',
          id: person.id,
          filename: photos[j]?.name || `${person.id}_${j+1}.jpg`,
          dataUrl
        });
      }
      const descs = compressed.length ? await computeDescriptorsFromDataUrls(compressed) : [];
      await postAdminAction({ action:'admin_upsert_descriptors', id: person.id, descs });
    }

    setMigrationStatus('Mengimpor cache descriptor ke browser…');
    try { await cacheClear(); } catch(_){}
    const remote = await fetchRemoteDescriptors();
    await persistDescriptorRecords(remote);
    await hydrateMatcherFromLocalCache('Siap server');
    await updateCacheStatus();
    await loadSettings();
    await refreshCount();
    updateServerCacheStatus(`cache server aktif · ${remote.length} data descriptor`);
    toast('✅ Migrasi selesai. Sistem sekarang memakai Supabase.', 'success');
    setMigrationStatus('Migrasi selesai. Website sekarang memakai Supabase, bukan Google Drive.');
  } catch (e) {
    console.error(e);
    toast('⛔ ' + e.message, 'error');
    setMigrationStatus('Migrasi gagal: ' + e.message);
  } finally {
    btn.disabled = false;
  }
});

/* === FOTO === */
let musyrifListCache = [];
async function loadMusyrifList(){
  const box = $('#musyrifList');
  box.innerHTML = `<p class="text-xs text-emerald-200/60 py-3 text-center">Memuat…</p>`;
  try {
    const res = await fetch(`${GAS_URL}?mode=labels`).then(r=>r.json());
    if (!res.ok) throw new Error(res.error || 'gagal');
    musyrifListCache = res.data || [];
    renderMusyrifList(musyrifListCache);
  } catch(e){
    box.innerHTML = `<p class="text-xs text-rose-300 py-3 text-center">⛔ ${escapeHtml(e.message)}</p>`;
  }
}
function renderMusyrifList(list){
  const box = $('#musyrifList');
  if (!list.length){
    box.innerHTML = `<p class="text-xs text-emerald-200/60 py-3 text-center">Tidak ada musyrif</p>`;
    return;
  }
  box.innerHTML = list.map(m => `
    <div class="musyrif-list-item ${m.id===currentMusyrifId?'active':''}" data-id="${escapeHtml(m.id)}">
      <div>
        <p class="text-sm font-semibold">${escapeHtml(m.nama||m.id)}</p>
        <p class="text-[11px] text-emerald-200/60">${escapeHtml(m.id)} · ${escapeHtml(m.kelas||'')}</p>
      </div>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4 text-emerald-300">
        <path d="m9 18 6-6-6-6"/>
      </svg>
    </div>
  `).join('');
  box.querySelectorAll('.musyrif-list-item').forEach(el => {
    el.addEventListener('click', () => selectMusyrif(el.dataset.id));
  });
}

$('#musyrifSearch').addEventListener('input', e => {
  const q = e.target.value.toLowerCase().trim();
  if (!q) return renderMusyrifList(musyrifListCache);
  renderMusyrifList(musyrifListCache.filter(m =>
    (m.id||'').toLowerCase().includes(q) ||
    (m.nama||'').toLowerCase().includes(q) ||
    (m.kelas||'').toLowerCase().includes(q)
  ));
});

async function selectMusyrif(id){
  currentMusyrifId = id;
  renderMusyrifList(musyrifListCache);
  const m = musyrifListCache.find(x => x.id === id);
  $('#photoMgrEmpty').classList.add('hidden');
  $('#photoMgr').classList.remove('hidden');
  $('#photoMgrName').textContent = m ? m.nama : id;
  $('#photoMgrMeta').textContent = `ID: ${id} · Kelas: ${m ? (m.kelas||'-') : '-'}`;
  await loadPhotosForCurrent();
}
$('#btnReloadPhotos').addEventListener('click', loadPhotosForCurrent);

async function loadPhotosForCurrent(){
  if (!currentMusyrifId) return;
  const grid = $('#photoGrid');
  grid.innerHTML = `<div class="col-span-full text-center text-emerald-200/60 text-sm py-6">Memuat foto…</div>`;
  $('#photoGridEmpty').classList.add('hidden');
  try {
    const res = await fetch(`${GAS_URL}?mode=admin_list_photos&id=${encodeURIComponent(currentMusyrifId)}&adminPassword=${encodeURIComponent(adminPwd)}`).then(r=>r.json());
    if (!res.ok) throw new Error(res.error || 'gagal');
    const photos = res.photos || [];
    if (!photos.length){
      grid.innerHTML = '';
      $('#photoGridEmpty').classList.remove('hidden');
      return;
    }
    grid.innerHTML = photos.map(p => `
      <div class="photo-card" data-fileid="${escapeHtml(p.id)}">
        <img src="${escapeHtml(p.url || p.dataUrl || '')}" alt="${escapeHtml(p.name)}" />
        <div class="photo-actions">
          <button class="btn-dl" data-action="download" title="Unduh">⬇</button>
          <button class="btn-del" data-action="delete" title="Hapus">🗑</button>
        </div>
      </div>
    `).join('');
    grid.querySelectorAll('.photo-card').forEach(card => {
      const fileId = card.dataset.fileid;
      const img = card.querySelector('img');
      card.querySelector('[data-action="download"]').addEventListener('click', e => {
        e.stopPropagation();
        const a = document.createElement('a');
        a.href = img.src; a.download = `${currentMusyrifId}_${fileId}.jpg`;
        document.body.appendChild(a); a.click(); a.remove();
      });
      card.querySelector('[data-action="delete"]').addEventListener('click', async e => {
        e.stopPropagation();
        if (!confirm('Hapus foto ini? Tidak bisa dibatalkan.')) return;
        try {
          const r = await fetch(GAS_URL, {
            method:'POST',
            body: JSON.stringify({
              action:'admin_delete_photo',
              adminPassword: adminPwd,
              fileId
            })
          }).then(r=>r.json());
          if (r.ok){
            toast('Foto dihapus', 'success');
            await cacheRemove(currentMusyrifId);
            loadPhotosForCurrent(); updateCacheStatus();
            if (adminPwd) syncFaceCacheToServer([currentMusyrifId], { silentToast:true }).catch(err => console.warn('sync delete gagal', err));
          }
          else toast('⛔ ' + (r.error || 'gagal'), 'error');
        } catch(err){ toast('⛔ ' + err.message, 'error'); }
      });
    });
  } catch(e){
    grid.innerHTML = `<div class="col-span-full text-center text-rose-300 text-sm py-6">⛔ ${escapeHtml(e.message)}</div>`;
  }
}

const uploadInput = $('#photoUploadInput');
const uploadDrop  = $('#photoUploadDrop');
['dragenter','dragover'].forEach(ev => uploadDrop.addEventListener(ev, e => {
  e.preventDefault(); e.stopPropagation(); uploadDrop.classList.add('dragover');
}));
['dragleave','drop'].forEach(ev => uploadDrop.addEventListener(ev, e => {
  e.preventDefault(); e.stopPropagation(); uploadDrop.classList.remove('dragover');
}));
uploadDrop.addEventListener('drop', e => {
  const files = Array.from(e.dataTransfer.files || []).filter(f => f.type.startsWith('image/'));
  if (files.length) uploadFiles(files);
});
uploadInput.addEventListener('change', e => {
  const files = Array.from(e.target.files || []);
  if (files.length) uploadFiles(files);
  e.target.value = '';
});

async function uploadFiles(files){
  if (!currentMusyrifId){ toast('Pilih musyrif dulu', 'error'); return; }
  const prog = $('#uploadProgress');
  prog.classList.remove('hidden');
  let success = 0, fail = 0;
  for (let i = 0; i < files.length; i++){
    const f = files[i];
    prog.textContent = `Mengupload ${i+1}/${files.length}: ${f.name}…`;
    try {
      const dataUrl = await compressImage(f, 800, 0.85);
      const res = await fetch(GAS_URL, {
        method:'POST',
        body: JSON.stringify({
          action:'admin_upload_photo',
          adminPassword: adminPwd,
          id: currentMusyrifId,
          filename: f.name, dataUrl
        })
      }).then(r=>r.json());
      if (res.ok) success++; else fail++;
    } catch(e){ fail++; }
  }
  prog.textContent = `Selesai · ${success} sukses · ${fail} gagal`;
  setTimeout(() => prog.classList.add('hidden'), 3000);
  if (success){
    toast(`✅ Berhasil upload ${success} foto`, 'success');
    try { await cacheRemove(currentMusyrifId); } catch(_){}
    updateCacheStatus();
    if (adminPwd) {
      try { await syncFaceCacheToServer([currentMusyrifId], { silentToast:true }); }
      catch(err) { console.warn('sync upload gagal', err); }
    }
  }
  if (fail) toast(`⛔ ${fail} foto gagal upload`, 'error');
  loadPhotosForCurrent();
}

function compressImage(file, maxSize, quality){
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => {
      const img = new Image();
      img.onload = () => {
        let w = img.width, h = img.height;
        if (w > maxSize || h > maxSize){
          const ratio = Math.min(maxSize / w, maxSize / h);
          w = Math.round(w * ratio); h = Math.round(h * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function compressDataUrl(dataUrl, maxSize, quality){
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let w = img.width, h = img.height;
      if (w > maxSize || h > maxSize){
        const ratio = Math.min(maxSize / w, maxSize / h);
        w = Math.round(w * ratio); h = Math.round(h * ratio);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

boot();
