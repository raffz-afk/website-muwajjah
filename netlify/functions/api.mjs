const TZ = 'Asia/Jakarta'
const DEFAULT_SETTINGS = {
  absen_start: '17:00',
  absen_end: '17:30',
  lan_prefix_whitelist: []
}
const BUCKET = 'face-photos'

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' }
})

const ok = (obj = {}) => json({ ok: true, ...obj })
const fail = (error, status = 400) => json({ ok: false, error: String(error || 'error') }, status)

function env(name) {
  const v = process.env[name]
  if (!v) throw new Error(`Env ${name} belum diisi`)
  return v
}

function getSupabaseBase() {
  const url = env('SUPABASE_URL').replace(/\/$/, '')
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY')
  return { url, serviceKey }
}

async function sbRest(path, { method = 'GET', query = {}, body, prefer } = {}) {
  const { url, serviceKey } = getSupabaseBase()
  const u = new URL(`${url}/rest/v1/${path}`)
  Object.entries(query || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v))
  })
  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`
  }
  if (prefer) headers.Prefer = prefer
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(u, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  if (!res.ok) throw new Error(typeof data === 'object' && data?.message ? data.message : text || `Supabase REST error ${res.status}`)
  return data
}

async function sbStorageList(prefix = '') {
  const { url, serviceKey } = getSupabaseBase()
  const res = await fetch(`${url}/storage/v1/object/list/${BUCKET}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ prefix, limit: 1000, offset: 0, sortBy: { column: 'name', order: 'asc' } })
  })
  const data = await res.json().catch(() => [])
  if (!res.ok) throw new Error(data?.message || `Gagal list storage ${res.status}`)
  return Array.isArray(data) ? data : []
}

async function sbStorageUpload(path, dataUrl) {
  const { url, serviceKey } = getSupabaseBase()
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''))
  if (!m) throw new Error('Format dataUrl tidak valid')
  const mime = m[1]
  const bytes = Buffer.from(m[2], 'base64')
  const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'content-type': mime,
      'x-upsert': 'true'
    },
    body: bytes
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.message || `Gagal upload storage ${res.status}`)
  return { mime, path }
}

async function sbStorageDelete(path) {
  const { url, serviceKey } = getSupabaseBase()
  const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'DELETE',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`
    }
  })
  if (!res.ok && res.status !== 404) {
    const text = await res.text()
    throw new Error(text || `Gagal hapus storage ${res.status}`)
  }
}

function publicUrl(path) {
  const { url } = getSupabaseBase()
  return `${url}/storage/v1/object/public/${BUCKET}/${path}`
}

function nowJakarta() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date()).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value
    return acc
  }, {})
  return {
    tanggal: `${parts.year}-${parts.month}-${parts.day}`,
    jam: `${parts.hour}:${parts.minute}:${parts.second}`
  }
}

function sanitizeFilename(name = '') {
  return String(name || 'photo.jpg').replace(/[^a-zA-Z0-9._-]+/g, '_')
}

function checkAdminPassword(pwd) {
  return String(pwd || '') === String(process.env.ADMIN_PASSWORD || 'bismillah')
}

async function loadSettings() {
  const rows = await sbRest('app_settings', { query: { select: 'key,value' } }).catch(() => [])
  const map = {}
  for (const row of rows || []) map[row.key] = row.value
  return {
    absen_start: map.absen_start || DEFAULT_SETTINGS.absen_start,
    absen_end: map.absen_end || DEFAULT_SETTINGS.absen_end,
    lan_prefix_whitelist: Array.isArray(map.lan_prefix_whitelist) ? map.lan_prefix_whitelist : []
  }
}

async function saveSettings(s) {
  const rows = [
    { key: 'absen_start', value: String(s.absen_start || DEFAULT_SETTINGS.absen_start) },
    { key: 'absen_end', value: String(s.absen_end || DEFAULT_SETTINGS.absen_end) },
    { key: 'lan_prefix_whitelist', value: Array.isArray(s.lan_prefix_whitelist) ? s.lan_prefix_whitelist : [] }
  ]
  await sbRest('app_settings', { method: 'POST', body: rows, prefer: 'resolution=merge-duplicates,return=minimal' })
}

async function modeLabels() {
  const rows = await sbRest('musyrif_profiles', {
    query: { select: 'id,nama,kelas', order: 'nama.asc' }
  }).catch(() => [])
  return ok({ data: rows || [] })
}

async function modeImages(url) {
  const id = url.searchParams.get('id') || ''
  if (!id) return fail('id required')
  const files = await sbStorageList(`${id}/`).catch(() => [])
  return ok({ id, images: files.map(f => publicUrl(`${id}/${f.name}`)) })
}

async function modeDescriptors(url) {
  const id = url.searchParams.get('id') || ''
  const query = id
    ? { select: 'id,descs,updated_at', id: `eq.${id}` }
    : { select: 'id,descs,updated_at', order: 'id.asc' }
  const rows = await sbRest('face_descriptors', { query }).catch(() => [])
  const data = (rows || []).map(r => ({ id: r.id, descs: r.descs || [], ts: r.updated_at ? Date.parse(r.updated_at) : Date.now() }))
  return ok({ data })
}

async function modeRecap(url) {
  const range = (url.searchParams.get('range') || 'today').toLowerCase()
  const { tanggal } = nowJakarta()
  const query = { select: 'tanggal,jam,nama,kelas,status', order: 'tanggal.desc,jam.desc' }
  if (range === 'today') query.tanggal = `eq.${tanggal}`
  if (range === 'week') {
    const d = new Date(`${tanggal}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() - 7)
    query.tanggal = `gte.${d.toISOString().slice(0, 10)}`
  }
  const rows = await sbRest('attendance_logs', { query }).catch(() => [])
  return ok({ range, data: rows || [] })
}

async function modeSettings() {
  return ok({ data: await loadSettings() })
}

async function modeAdminListPhotos(url) {
  const pwd = url.searchParams.get('adminPassword') || ''
  if (!checkAdminPassword(pwd)) return fail('Tidak diizinkan', 403)
  const id = url.searchParams.get('id') || ''
  if (!id) return fail('id required')
  const files = await sbStorageList(`${id}/`).catch(() => [])
  const photos = files.map(f => ({
    id: `${id}/${f.name}`,
    name: f.name,
    mimeType: f.metadata?.mimetype || 'image/jpeg',
    size: f.metadata?.size || 0,
    url: publicUrl(`${id}/${f.name}`)
  }))
  return ok({ photos })
}

async function actionAbsensi(body) {
  const musyrifId = String(body.id || '').trim()
  const nama = String(body.nama || '').trim()
  const kelas = String(body.kelas || '').trim()
  const status = String(body.status || 'Hadir').trim()
  if (!musyrifId || !nama) return fail('id/nama kosong')
  const { tanggal, jam } = nowJakarta()
  const dup = await sbRest('attendance_logs', {
    query: { select: 'id', tanggal: `eq.${tanggal}`, nama: `eq.${nama}`, limit: '1' }
  }).catch(() => [])
  if (Array.isArray(dup) && dup.length) return json({ ok:false, error:'sudah absen hari ini', duplicate:true })
  await sbRest('attendance_logs', {
    method: 'POST',
    body: [{ musyrif_id: musyrifId, tanggal, jam, nama, kelas, status }],
    prefer: 'return=minimal'
  })
  return ok({ message: `Absensi tercatat: ${nama} (${status})` })
}

async function actionAdminSaveSettings(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  await saveSettings(body.settings || {})
  return ok({ data: await loadSettings() })
}

async function actionAdminUpsertMusyrif(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  const items = Array.isArray(body.items) ? body.items : []
  const rows = items.map(x => ({ id: String(x.id || '').trim(), nama: String(x.nama || '').trim(), kelas: String(x.kelas || '').trim() })).filter(x => x.id)
  if (!rows.length) return fail('items kosong')
  await sbRest('musyrif_profiles', { method: 'POST', body: rows, prefer: 'resolution=merge-duplicates,return=minimal' })
  return ok({ count: rows.length })
}

async function actionAdminImportLogs(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  const logs = Array.isArray(body.logs) ? body.logs : []
  if (body.clear) {
    await sbRest('attendance_logs', { method: 'DELETE', query: { id: 'gt.0' } }).catch(() => null)
  }
  const rows = logs.map(x => ({
    tanggal: String(x.tanggal || '').trim(),
    jam: String(x.jam || '00:00:00').trim(),
    nama: String(x.nama || '').trim(),
    kelas: String(x.kelas || '').trim(),
    status: String(x.status || 'Hadir').trim()
  })).filter(x => x.tanggal && x.nama)
  if (rows.length) {
    await sbRest('attendance_logs', { method: 'POST', body: rows, prefer: 'return=minimal' })
  }
  return ok({ count: rows.length })
}

async function deleteAllPhotosForId(id) {
  const files = await sbStorageList(`${id}/`).catch(() => [])
  for (const f of files) await sbStorageDelete(`${id}/${f.name}`)
}

async function actionAdminResetPhotos(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  const id = String(body.id || '').trim()
  if (!id) return fail('id required')
  await deleteAllPhotosForId(id)
  await sbRest('face_descriptors', { method: 'DELETE', query: { id: `eq.${id}` } }).catch(() => null)
  return ok({ id })
}

async function actionAdminUploadPhoto(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  const id = String(body.id || '').trim()
  const filename = sanitizeFilename(body.filename || `photo_${Date.now()}.jpg`)
  const dataUrl = String(body.dataUrl || '')
  if (!id) return fail('id required')
  const path = `${id}/${filename}`
  await sbStorageUpload(path, dataUrl)
  await sbRest('face_descriptors', { method: 'DELETE', query: { id: `eq.${id}` } }).catch(() => null)
  return ok({ fileId: path, name: filename, url: publicUrl(path) })
}

async function actionAdminDeletePhoto(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  const fileId = String(body.fileId || '').trim()
  if (!fileId) return fail('fileId required')
  const ownerId = fileId.split('/')[0] || ''
  await sbStorageDelete(fileId)
  if (ownerId) await sbRest('face_descriptors', { method: 'DELETE', query: { id: `eq.${ownerId}` } }).catch(() => null)
  return ok({ ownerId })
}

async function actionAdminUpsertDescriptors(body) {
  if (!checkAdminPassword(body.adminPassword)) return fail('Tidak diizinkan', 403)
  const items = Array.isArray(body.items) ? body.items : [{ id: body.id, descs: body.descs }]
  let saved = 0
  let deleted = 0
  for (const item of items) {
    const id = String(item?.id || '').trim()
    const descs = Array.isArray(item?.descs) ? item.descs : []
    if (!id) continue
    if (descs.length) {
      await sbRest('face_descriptors', {
        method: 'POST',
        body: [{ id, descs, updated_at: new Date().toISOString() }],
        prefer: 'resolution=merge-duplicates,return=minimal'
      })
      saved++
    } else {
      await sbRest('face_descriptors', { method: 'DELETE', query: { id: `eq.${id}` } }).catch(() => null)
      deleted++
    }
  }
  return ok({ saved, deleted })
}

export default async (req) => {
  try {
    const url = new URL(req.url)
    if (req.method === 'GET') {
      const mode = url.searchParams.get('mode') || 'labels'
      if (mode === 'labels') return modeLabels()
      if (mode === 'images') return modeImages(url)
      if (mode === 'descriptors') return modeDescriptors(url)
      if (mode === 'recap') return modeRecap(url)
      if (mode === 'settings') return modeSettings()
      if (mode === 'admin_list_photos') return modeAdminListPhotos(url)
      return fail('unknown mode', 404)
    }

    if (req.method === 'POST') {
      const body = await req.json().catch(() => ({}))
      const action = String(body.action || '').trim()
      if (action === 'admin_login') return checkAdminPassword(body.adminPassword) ? ok({}) : fail('Kata sandi salah', 403)
      if (action === 'admin_save_settings') return actionAdminSaveSettings(body)
      if (action === 'admin_upsert_musyrif') return actionAdminUpsertMusyrif(body)
      if (action === 'admin_import_logs') return actionAdminImportLogs(body)
      if (action === 'admin_reset_photos') return actionAdminResetPhotos(body)
      if (action === 'admin_upload_photo') return actionAdminUploadPhoto(body)
      if (action === 'admin_delete_photo') return actionAdminDeletePhoto(body)
      if (action === 'admin_upsert_descriptors') return actionAdminUpsertDescriptors(body)
      return actionAbsensi(body)
    }

    return fail('method not allowed', 405)
  } catch (err) {
    return fail(err.message || String(err), 500)
  }
}

export const config = { path: '/api' }
